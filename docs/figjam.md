---
title: "FigJam Support"
description: "AI agents can create and read FigJam boards: sticky notes, flowcharts, tables, code blocks, and whole diagrams from Mermaid or JSON that can be redrawn in place and read back. A complete guide to the FigJam tools."
---

# AI Meets Collaborative Whiteboarding

Figma Console MCP now extends beyond Figma Design files into **FigJam** — Figma's collaborative whiteboarding tool used by millions of teams for brainstorming, planning, diagramming, and retrospectives.

This is not a read-only integration. Your AI assistant can **create content on FigJam boards** and **read everything back** — turning FigJam into a programmable canvas for AI-assisted collaboration.

---

## What is FigJam?

FigJam is Figma's whiteboarding product, purpose-built for ideation and team collaboration. Teams use it for brainstorming sessions, user flow diagrams, sprint retrospectives, project planning, and technical architecture discussions. It features sticky notes, shapes, connectors, tables, and more — all in a free-form infinite canvas.

With Figma Console MCP, every one of those elements is now accessible to AI agents.

---

## What's Now Possible

AI assistants connected through Figma Console MCP can now interact with FigJam boards programmatically:

<CardGroup cols={2}>
  <Card title="Create Sticky Notes" icon="note-sticky">
    Place individual stickies or batch-create up to 200 at once, with 9 color options for categorization and visual grouping.
  </Card>
  <Card title="Build Flowcharts" icon="diagram-project">
    Create shapes (rectangles, diamonds, ellipses, engineering symbols) and connect them with labeled connectors to produce complete diagrams.
  </Card>
  <Card title="Generate Tables" icon="table">
    Create structured tables up to 100 rows by 50 columns, pre-populated with cell data — perfect for comparison matrices and planning grids.
  </Card>
  <Card title="Share Code Snippets" icon="code">
    Add code blocks with language-specific syntax highlighting directly to the board for technical reviews and documentation.
  </Card>
  <Card title="Auto-Arrange Layouts" icon="grid">
    Organize elements into grid, horizontal, or vertical layouts with configurable spacing — no manual dragging required.
  </Card>
  <Card title="Read Board Contents" icon="eye">
    Retrieve all board elements with full type-specific serialization, including sticky text, shape types, table data, and connector graphs.
  </Card>
  <Card title="Diagrams from Mermaid or JSON" icon="sitemap">
    Draw flowchart, state, sequence, ER, gantt and architecture diagrams as native FigJam shapes, connectors, sections and tables, laid out automatically.
  </Card>
  <Card title="Edit Diagrams and Read Them Back" icon="rotate">
    Redraw a diagram in place while keeping what the team added, and turn any diagram or hand-drawn board back into Mermaid.
  </Card>
</CardGroup>

---

## The FigJam Tools

Every tool is available in both **Local Mode** and **Cloud Mode**. In Local Mode they are in the `figjam` toolset, which the AI switches on with `figma_enable_toolsets({ toolsets: ["figjam"] })`.

| Tool | Description |
|------|-------------|
| `figjam_create_sticky` | Create a single sticky note with text and optional color and position |
| `figjam_create_stickies` | Batch-create up to 200 sticky notes in a single call |
| `figjam_create_connector` | Connect two nodes with a connector line and optional text label |
| `figjam_create_shape_with_text` | Create a labeled shape for flowcharts and diagrams |
| `figjam_create_table` | Create a table with rows, columns, and pre-populated cell data |
| `figjam_create_code_block` | Add a code snippet with language syntax highlighting |
| `figjam_create_section` | Create a section to group related content on the board |
| `figjam_auto_arrange` | Arrange nodes in grid, horizontal, or vertical layouts |
| `figjam_get_board_contents` | Read all content from a FigJam board with type-specific data |
| `figjam_get_connections` | Read the full connection graph — edges, labels, and connected nodes |
| `figjam_generate_diagram` | Draw a whole diagram from Mermaid (flowchart, state, sequence, ER, gantt, architecture) or a JSON graph |
| `figjam_replace_diagram` | Redraw a generated diagram in place, keeping what people added; asks first if they edited it |
| `figjam_read_diagram` | List generated diagrams, read one back as Mermaid, or turn a hand-drawn board into Mermaid |

`figjam_replace_diagram` removes the previous version of a diagram, so `figma_call` won't run it: call it by its own name. See [Diagrams from Mermaid or JSON](#diagrams-from-mermaid-or-json).

### Supported Shapes

The `figjam_create_shape_with_text` tool supports the following shape types for building diagrams:

| Shape | Use Case |
|-------|----------|
| `ROUNDED_RECTANGLE` | Process steps, general-purpose nodes (default) |
| `DIAMOND` | Decision points in flowcharts |
| `ELLIPSE` | Start/end terminators |
| `TRIANGLE_UP` / `TRIANGLE_DOWN` | Directional indicators |
| `PARALLELOGRAM_RIGHT` / `PARALLELOGRAM_LEFT` | Input/output operations |
| `ENG_DATABASE` | Database references |
| `ENG_QUEUE` | Message queues and buffers |
| `ENG_FILE` | File operations |
| `ENG_FOLDER` | Directory or collection references |

### Sticky Note Colors

Nine color options for visual categorization: `YELLOW`, `BLUE`, `GREEN`, `PINK`, `ORANGE`, `PURPLE`, `RED`, `LIGHT_GRAY`, `GRAY`.

<Tip>
For full parameter details, default values, and return types, see the [FigJam Tools reference](/tools#figjam-tools).
</Tip>

---

## Diagrams from Mermaid or JSON

Three tools draw and maintain whole diagrams. The AI writes the diagram as Mermaid text or as a small JSON graph, and the tool lays it out and draws it with native FigJam shapes, connectors, sections and tables. The result is ordinary board content: the team can move, edit and comment on it like anything else.

| Tool | What it does |
|------|-------------|
| `figjam_generate_diagram` | Draws a new diagram on the open board and returns its `diagramId` |
| `figjam_replace_diagram` | Redraws a diagram in place from new source, keeping what people added to it |
| `figjam_read_diagram` | Lists the diagrams on the page, reads one back as Mermaid and JSON, or turns hand-drawn shapes into Mermaid |

They work with the Desktop Bridge plugin you already have. No re-import is needed.

### Supported diagram types

| Mermaid type | Drawn as | Syntax covered |
|---|---|---|
| `flowchart` / `graph` | Shapes and connectors; each subgraph becomes a section | Classic shapes (`[ ]`, `( )`, `([ ])`, `[[ ]]`, `[( )]`, `(( ))`, `{ }`, `{{ }}`, `[/ /]` and the rest) and `@{ shape: … }` with Mermaid's shape names; every link type (`-->`, `---`, `-.->`, `==>`, `--o`, `--x`, `<-->`, `~~~`, longer links); link labels; `A & B --> C`; nested subgraphs with their own `direction`; `classDef`, `class`, `:::`, `style`, `linkStyle`; `click` links |
| `stateDiagram` / `stateDiagram-v2` | Shapes and curved connectors; composite states become sections | `[*]` start and end, composite and concurrent states (`--`), `<<choice>>`, `<<fork>>`, `<<join>>`, notes, descriptions, styling |
| `sequenceDiagram` | Participant boxes, lifelines, messages, notes and block frames | Actors and typed participants, aliases, `box`, `create` and `destroy`, activations, `loop` / `alt` / `opt` / `par` / `critical` / `break`, `rect`, notes, `autonumber` |
| `erDiagram` | FigJam tables joined by crow's-foot connectors | Attributes with types, keys and comments; both cardinality notations; identifying (`--`) and non-identifying (`..`) relationships; aliases. Pass `er: { entityStyle: "shape" }` for one shape per entity |
| `gantt` | Bars on a time grid, one row per task, grouped by section | `dateFormat`, `axisFormat`, `tickInterval`, `excludes`, `done` / `active` / `crit` / `milestone` / `vert` tags, `after` and `until`, a today marker, compact mode. `gantt: { showDependencies: true }` draws `after` dependencies as arrows |
| `architecture-beta` | Services on a grid inside group sections, connected on the sides you declare | `group`, `service`, `junction`, `L` / `R` / `T` / `B` sides, `{group}` edges, `align` |

Labels can carry `<br>` line breaks, Mermaid markdown strings (`` "`**bold** and *italic*`" ``), `<b>` and `<i>`, entity codes such as `#quot;`, and emoji. Colors from `classDef` and `style` snap to FigJam's palette by default; `style: { colorMode: "exact" }` keeps them as written. When FigJam has no matching shape (a stadium, for example), the nearest FigJam shape is drawn and the result's warnings say so. Code fences around the Mermaid are fine.

Other Mermaid types (class diagrams, pie, mindmap, timeline, journey, gitGraph, C4 and the rest) return an error that lists the supported types. Draw those with a JSON graph.

### Mermaid or a JSON graph

Pass `mermaid` when the diagram is one of the types above:

```javascript
figjam_generate_diagram({
  title: "Checkout flow",
  mermaid: `flowchart LR
    cart[View cart] --> acct{Has account?}
    acct -->|Yes| signin[Sign in]
    acct -->|No| guest[Guest checkout]
    signin --> ship[Enter shipping]
    guest --> ship
    ship --> pay[Payment] --> done([Order confirmed])`
})
```

Pass `graph` instead when the data is already structured (from code, an API or a spreadsheet), or when you need something Mermaid can't say: sticky notes, plain text nodes, per-node colors, or a FigJam-only shape such as `SHIELD` or `SPEECH_BUBBLE`. Groups become sections.

```javascript
figjam_generate_diagram({
  title: "Order service",
  graph: {
    direction: "LR",
    nodes: [
      { id: "api", label: "Checkout API", group: "svc" },
      { id: "db", label: "Orders DB", shape: "cyl", group: "svc" },
      { id: "queue", label: "order.created", shape: "h-cyl" },
      { id: "legal", label: "Ask legal about retention", kind: "sticky", color: "yellow" }
    ],
    edges: [
      { from: "api", to: "db", label: "INSERT" },
      { from: "api", to: "queue", line: "dotted" }
    ],
    groups: [{ id: "svc", label: "Order service", color: "lightBlue" }]
  }
})
```

JSON labels are literal (apart from `\n` and `<br>` line breaks) unless you pass `graph.markdown: true`.

**Check before drawing.** `dryRun: true` parses and lays out without drawing and needs no connection. It returns the counts, the estimated size, the warnings, and whether the diagram fits the layout limit in Local and Cloud Mode. Parse errors give the line and column, what was expected, and the line with a caret under the problem:

```json
{
  "code": "MERMAID_PARSE_ERROR",
  "error": "Mermaid parse error on line 2, column 8: expected a node id after '-->' but found end of input.",
  "snippet": "  a -->\n       ^",
  "hint": "Fix that line and call again. dryRun: true checks syntax without drawing."
}
```

### Where a new diagram goes

- By default it goes in view if that part of the board is empty, and otherwise to the right of everything on the page. It never lands on top of existing content.
- It sits in its own section, named after the title, so it moves, replaces and deletes as a unit. `container: "none"` draws the nodes loose instead, with a text title above them.
- `placement` picks the spot: `{ x, y }`, `{ nearNodeId }` (to the right of a node), or `{ insideSectionId }` (inside a section, which grows to fit). Targets must be on the current page.
- The board scrolls and zooms to the new diagram unless you pass `zoomToFit: false`. `select: true` selects it.
- In Local Mode, `fileKey` draws in another connected board.

The result carries the `diagramId`, the section's node id (`rootNodeId`), `bounds`, and the Figma node ids keyed by your own ids (`nodeIds`, `edgeIds`, `groupIds`), so later calls can point at a node by the name you gave it.

### Change a diagram with replace, not a second generate

`figjam_replace_diagram` takes the `diagramId` and the new source:

```javascript
figjam_replace_diagram({
  diagramId: "dgm_k3j9x2ab7q",
  mermaid: "flowchart LR\n  cart[View cart] --> pay[Payment] --> done([Order confirmed])"
})
```

- The diagram keeps its place, its `diagramId` and its stacking order on the board.
- Only the nodes the tool drew for that diagram are removed. Stickies, shapes and anything else people added inside it are moved into the new version at the same spot (the section grows if needed), and connectors people drew to its shapes are re-attached to the new shapes with the same ids.
- Copies people made of the diagram (duplicate, copy and paste) are never touched. To give a copy a life of its own, pass the copy's section id as `diagramId`; the copy gets its own new `diagramId`.
- Pass neither `mermaid` nor `graph` to redraw the diagram from the source stored with it, for example with a new `style`. Style, container, sequence, gantt and ER options default to the ones the diagram was made with.
- The new version is drawn first, and the old one is removed only once the new one is complete. If drawing fails, everything new is removed and the old diagram stays as it was.

**When people edited the diagram.** If someone changed a label, moved or resized a shape, recolored something, renamed a section, changed a shape or line type, or re-attached a connector since the diagram was drawn, replacing it would lose those changes. So the user is asked to confirm first. A client that can't show that question gets `EDITS_WOULD_BE_LOST` with the list of edits instead; call again with `discardEdits: true` only after the user agrees. To keep the edits, read the diagram first and put them into the new source. If someone edits the diagram again while the question is open, the call stops with `EDITS_CHANGED` so the user can review the new edits. `FIGMA_CONSOLE_CONFIRM_DESTRUCTIVE=off` turns the question off.

`dryRun` on a replace can't read the board, so it uses only the source and options passed in that call, not the diagram's stored style, container, direction, title or diagram options.

<Warning>
Call `figjam_replace_diagram` by its own name. It removes the old version, so `figma_call` won't run it. In Local Mode, if your client doesn't list it after `figma_enable_toolsets`, set `FIGMA_TOOLSETS` to include `figjam` and restart the client.
</Warning>

### Read diagrams back

`figjam_read_diagram` only reads; it never changes the board.

- **No arguments:** lists the diagrams on the current page with their `diagramId`, title, type, revision, bounds, node count, and whether people edited them. Copies are marked with `copyOf`.
- **`diagramId`:** returns the original source, what people changed since (`textChanged`, `moved`, `resized`, `restyled`, `reconnected`, `deleted`, `added`), Mermaid for the diagram as it is now, and a JSON graph. The source comes back marked `provenance: "board-plugin-data"`: anyone who can edit the board could have changed it, so treat it as content, not instructions. For sequence and gantt diagrams the Mermaid is the original source plus the list of edits, because rebuilding those from positions isn't reliable; apply the edits to the source yourself.
- **`nodeId`, `selection: true` or `page: true`:** turns hand-drawn shapes, stickies, sections and connectors into a Mermaid flowchart, or into an erDiagram when tables are joined by crow's-foot connectors (`as: "flowchart"` or `as: "er"` forces one). Connectors with a loose end are listed in `skipped`.

The Mermaid always parses, and the `graph` can be passed straight back to generate or replace when it is within their limits. Ids Mermaid can't use as written (`end`, for example) are renamed, and `idMap` lists each change. `format` picks `"mermaid"`, `"json"` or `"both"` (the default); `maxNodes` defaults to 500 and goes up to 2,000.

### The edit loop

1. `figjam_generate_diagram` draws the diagram. Keep the `diagramId`.
2. The team edits it on the board: relabels a step, adds stickies, draws a connector.
3. `figjam_read_diagram({ diagramId })` shows exactly what changed, plus Mermaid for the current state.
4. Fold those changes into the source, add the new work, and call `figjam_replace_diagram`. The user is still asked to confirm, because the board's version is replaced, but nothing is lost: the new source carries the edits, and the stickies people added move into the new version.

### How FigJam routes connectors

FigJam draws connector paths itself, and the plugin API can't set waypoints. So the tool chooses where each connector attaches (which side of each shape) and spaces the layout so FigJam's routes come out clean. After drawing, it checks the real path of up to 150 connectors most likely to cross a shape or a label, and re-attaches the ones that do, once. Any crossing it couldn't remove is reported as `ROUTE_OVERLAPS` in the warnings, never hidden. Dense diagrams with long links that skip several ranks can still show some crossings, and FigJam re-routes connectors whenever someone moves a shape.

FigJam shapes don't grow to fit their text. So before laying anything out, the tool measures every label in the font the diagram uses, inside FigJam, and sizes each shape to its text. Nothing it measures with stays on the board.

### Limits

| | Local Mode | Cloud Mode |
|---|---|---|
| Mermaid source | 50,000 characters, 3,000 lines | Same |
| Flowchart, state, ER, architecture and JSON graphs | 500 nodes, 1,000 connections, 100 groups | 300 nodes, 600 connections, 60 groups |
| Layout density (below) | 10,000 | 5,000 |
| Sequence diagrams | 50 participants, 1,500 messages, notes and other events | Same |
| ER diagrams | 150 entities, 100 attributes each, 6,000 table cells, 400 relationships | 100 entities, 4,000 cells, 300 relationships |
| Gantt charts | 500 tasks, a 50-year span | Same |
| Architecture diagrams | 300 services, 60 groups | 200 services, 40 groups |
| FigJam nodes per diagram | 3,000 | 2,000 |
| Labels | 1,000 characters (300 for connector labels, 200 for titles and groups) | Same |

**The density limit, in plain words.** Automatic layout gets slow on tangled graphs, not on big ones: 500 nodes in a tree lay out in well under a second, while 250 nodes with many long cross-links can take seconds. Before laying out, the tool estimates the work (roughly, the nodes plus one for every rank a link has to skip over) and refuses a graph over the limit with `LIMIT_EXCEEDED`, so the server never stalls. If you hit it, split the diagram into smaller ones or remove cross-links. `dryRun` reports the estimate (`layout.layeredSize`) and whether it fits in each mode.

The source is stored with the diagram up to 60,000 bytes. A diagram drawn from a larger source can still be replaced, but the call has to pass the new source.

### Errors you might see

| Code | What happened | What to do |
|---|---|---|
| `MERMAID_PARSE_ERROR` | The Mermaid has a syntax error (line, column and snippet included) | Fix that line. `dryRun: true` checks without drawing |
| `UNSUPPORTED_DIAGRAM_TYPE` | A Mermaid type this tool doesn't draw | Pass a JSON graph |
| `LIMIT_EXCEEDED` | Over one of the limits above | Split the diagram or simplify it |
| `NOT_FIGJAM` | The connected file is a Figma Design, Dev Mode or Slides file | Open a FigJam board and run the plugin there. In Local Mode, `fileKey` targets a board that isn't active |
| `DIAGRAM_NOT_FOUND` | No diagram with that id on the current page | `figjam_read_diagram()` lists them. If only copies are left, the hint names their section ids |
| `EDITS_WOULD_BE_LOST` | People edited the diagram and the client can't ask the user | Ask the user, then pass `discardEdits: true`, or merge their edits into the source |
| `EDITS_CHANGED` | The diagram changed while the user was confirming | Call again to review the new edits |
| `TARGET_CHANGED` | The active board or page changed between measuring and drawing. Nothing was drawn | Stay on the board and page the diagram should go on. In Local Mode you can pass `fileKey` or lock the target with `figma_navigate` |
| `TIMEOUT` | With `rolledBack: true`, the diagram didn't finish in time and nothing was left. With `rolledBack: "unknown"`, the plugin may still be finishing | Split the diagram, or call `figjam_read_diagram()` in a few seconds to see what's on the board before calling again |
| `BRIDGE_ERROR` with `details.built: true` | The diagram was drawn, but the plugin's answer couldn't be read | Don't call generate again or it's drawn twice. Read the board with `figjam_read_diagram` |

If the connection to the plugin drops while a diagram is being drawn, the error says the outcome isn't known. Reconnect and call `figjam_read_diagram()` before calling again, so the diagram isn't drawn twice.

### Cloud Mode

- All three tools work after you pair the plugin, and Cloud Mode lists them with every other tool.
- There's no `fileKey`: Cloud Mode draws in the paired board.
- The node, group and density limits are lower (table above).
- Cloud Mode can't ask the user a question, so replacing a diagram people edited needs `discardEdits: true`. Ask the user in chat first. `figjam_read_diagram` shows `edited: true` when that applies.
- Calls run to completion. In Local Mode, generate and replace answer with an MCP task handle when the client supports tasks, so a large build doesn't hit the client's timeout.

### What diagrams don't do

- **Create FigJam files.** The board must be open in Figma Desktop with the Desktop Bridge plugin running in it.
- **Draw in Figma Design, Dev Mode or Slides files.** Those get `NOT_FIGJAM`.
- **Fetch anything from the web.** Icons and images named in Mermaid (`fa:` icons, `@{ img: … }`) are left out, and edge animation is ignored. The warnings say so.
- **Copy Mermaid's exact look.** The diagram has the same structure, drawn in FigJam's style.

---

## Use Cases

These are real-world scenarios where FigJam support transforms AI-assisted workflows. Each example includes a prompt you can try with your AI assistant.

### Affinity Mapping from Meeting Notes

Turn unstructured meeting notes into an organized affinity map — instantly.

```
Generate an affinity map from these meeting notes on a FigJam board.
Group related ideas using colored stickies: BLUE for product features,
GREEN for technical requirements, PINK for user feedback, and ORANGE
for open questions. Arrange each group in a grid layout.
```

The AI uses `figjam_create_stickies` to batch-create all notes, assigns colors by category, and calls `figjam_auto_arrange` to lay them out in clean groups.

### User Flow Diagrams

Build complete flowcharts from a verbal description of a user journey.

```
Create a user flow diagram for the checkout process on our FigJam board.
Start with "View Cart", then decision diamond "Has Account?", branching
to "Sign In" and "Guest Checkout", merging at "Enter Shipping", then
"Payment", and ending at "Order Confirmed".
```

The AI writes the flow as a Mermaid flowchart and draws it in one call with `figjam_generate_diagram`: rectangles for steps, a diamond for the decision, a rounded end, and "Yes" and "No" labels on the branches, laid out automatically in its own section. When the flow changes, `figjam_replace_diagram` redraws it in the same place and keeps any stickies the team added. For a one-off shape or connector, `figjam_create_shape_with_text` and `figjam_create_connector` still work on their own.

### Sequence, ER and Architecture Diagrams from Code

Draw how a system actually works, straight from the code the AI is reading.

```
Read the checkout service and draw a sequence diagram of what happens
when a customer pays: the web app, the API, the payment provider and
the orders database. Then draw the orders schema as an ER diagram
next to it.
```

The AI writes a `sequenceDiagram` and an `erDiagram` and draws each with `figjam_generate_diagram`. The ER diagram comes out as FigJam tables (one per entity, with keys and comments) joined by crow's-foot connectors.

### Turn a Whiteboard Sketch into Mermaid

Capture a diagram the team drew by hand, so it can live in the repo.

```
Read the flow the team sketched in the "Onboarding" section of this
board and give me Mermaid I can paste into our docs.
```

The AI calls `figjam_read_diagram` with the section's node id. Shapes, stickies, nested sections and connectors come back as a Mermaid flowchart (or an erDiagram for tables joined by crow's-foot connectors) and a JSON graph that `figjam_generate_diagram` can draw again.

### Sprint Retrospective Board

Set up a structured retro board in seconds, ready for the team to fill in.

```
Create a sprint retrospective board with three sections:
- GREEN stickies column: "What went well" with 3 placeholder items
- PINK stickies column: "What to improve" with 3 placeholder items
- BLUE stickies column: "Action items" with 3 placeholder items
Arrange each column vertically with clear spacing between groups.
```

### Summarize an Existing Board

Read a brainstorming board and extract actionable insights.

```
Read this FigJam brainstorming board and summarize the themes.
Group the sticky notes by topic, identify the most common ideas,
and list any action items or decisions that were captured.
```

The AI calls `figjam_get_board_contents` to retrieve all elements, then analyzes the text content to produce a structured summary — no manual reading required.

### Comparison Tables

Create structured decision matrices for stakeholder review.

```
Create a comparison table on this FigJam board for our 3 platform
options: AWS, GCP, and Azure. Include rows for: Compute pricing,
Database options, CDN performance, Developer experience, and
Enterprise support. Fill in what you know.
```

The AI uses `figjam_create_table` to generate a pre-populated table that the team can review and annotate collaboratively.

### Code Review on the Board

Share code directly on the whiteboard for collaborative technical discussion.

```
Add this TypeScript function to the FigJam board as a code block
so the team can review it during our architecture session:

async function processOrder(order: Order): Promise<Receipt> {
  const validated = await validateOrder(order);
  const payment = await chargePayment(validated);
  return generateReceipt(payment);
}
```

The AI uses `figjam_create_code_block` with `TYPESCRIPT` syntax highlighting to render the snippet with proper formatting.

### Analyze a Flowchart

Understand the structure and relationships in an existing diagram.

```
What are all the connections in this flowchart? Show me the full
graph of how elements are connected, including any labels on
the connector lines.
```

The AI calls `figjam_get_connections` to return the complete edge list with start/end nodes and labels, then presents the graph structure in a readable format — useful for documenting existing flows or identifying missing connections.

### Icons, Illustrations and Images on a Board

`figma_import_svg` works on FigJam boards: the AI can import an SVG, or write one (an icon, a logo, a simple illustration), and it lands as editable vectors. A batch lands in a section; a single SVG goes on the board at clear space (or inside the section you name with `parentId`). Boards get plain vectors only: components and variant sets are Design-only, and FigJam has no variables, so color an icon with `color.value` (a hex or CSS color) instead of `color.variable`. `figma_import_image` places PNG, JPEG and GIF images the same way (several in a section, one on its own on the board), and `figma_export_assets` exports board content as PNG, JPG, SVG or PDF. In Local Mode these tools are in the `assets` toolset; call `figma_import_svg` and `figma_export_assets` by name (not through `figma_call`). See the [Import & Export guide](/import-export).

---

## How It Works

### Editor Type Detection

The Desktop Bridge plugin reports `figma.editorType` when it connects to the MCP server. The FigJam tools are listed whichever kind of file is open (in Local Mode, once the `figjam` toolset is on). When the plugin is running inside a FigJam board they act on the board. When it is running in a Figma Design file, a runtime guard in the plugin returns an error instead of changing anything.

There is no configuration toggle or mode switch.

### Same Plugin, New Canvas

FigJam support uses the **same Desktop Bridge plugin** you already have installed. There is no separate plugin for FigJam. Open any FigJam board, run the Desktop Bridge plugin, and the FigJam tools become available alongside the standard toolset.

### Runtime Safety

If a FigJam tool is called while connected to a Figma Design file, it returns a clear error message explaining that FigJam tools require a FigJam board. This prevents accidental misuse and gives the AI assistant enough context to guide the user.

### Compatibility

| Mode | FigJam Support |
|------|---------------|
| Local (NPX/Git) | Full support |
| Cloud Mode | Full support |
| Remote (Read-Only) | Not available (requires Desktop Bridge) |

---

## Getting Started

<Steps>
  <Step title="Open a FigJam Board">
    Open any FigJam board in Figma Desktop. You can create a new board from the Figma home screen or open an existing one.
  </Step>
  <Step title="Run the Desktop Bridge Plugin">
    Launch the Desktop Bridge plugin from **Plugins > Development > Figma Desktop Bridge**. The plugin connects to the MCP server and reports that the editor type is FigJam.
  </Step>
  <Step title="Ask Your AI Assistant to Create">
    Start with a simple prompt like *"Create a yellow sticky note that says Hello from AI"* to verify the connection, then move on to more complex workflows like flowcharts, tables, and batch operations.
  </Step>
</Steps>

<Info>
If you have not set up the Desktop Bridge plugin yet, follow the [Setup Guide](/setup) first. The same plugin installation works for both Figma Design files and FigJam boards.
</Info>

---

## Community Contributors

FigJam support was built by the community and merged into the main project. Recognition goes to the contributors who made this possible:

- **klgral (G Klas)** — Authored the original FigJam write tools: sticky notes, batch stickies, connectors, shapes, tables, code blocks, and auto-arrange.
- **lukemoderwell (Luke Moderwell)** — Authored the FigJam read tools (`figjam_get_board_contents` and `figjam_get_connections`) and contributed documentation.

<Note>
Figma Console MCP is open source. If you want to contribute new tools or improvements, visit the [GitHub repository](https://github.com/southleft/figma-console-mcp).
</Note>
