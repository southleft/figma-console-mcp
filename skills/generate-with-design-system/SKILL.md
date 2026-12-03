---
name: generate-with-design-system
description: Build a screen, section, or flow in Figma using only the file's or library's real design system — existing components, variables and text styles — and report anything missing to the person instead of inventing it. Use whenever the user asks to design, mock up, lay out, or generate UI in Figma ("make a settings page", "build a pricing section", "lay out this form with our components"). Not for creating or editing the components themselves.
---

# Generate in Figma with the design system

> **Tools (Local Mode):** this skill uses tools outside the core set. If they aren't in your tool list, call `figma_enable_toolsets({ toolsets: ["inspect", "docs"] })` once at the start; if they still don't appear, call them through `figma_call({ tool, arguments })`. Cloud Mode lists every tool, so skip this there.

The rule is simple: **build with what exists, and mark what doesn't, right where it belongs.** A missing component, a missing part of a component, or a missing token is something to point out, not a problem for you to solve with a look-alike. If the system has no pagination, the layout gets a labeled note where the pagination would be, saying so. If you're unsure whether a component fits, the person decides.

Work through the steps in order. Don't start building (step 5) until every need has a decided action.

## 1. Confirm the target

- `figma_list_open_files` shows which file is active. If the user means another file, run `figma_navigate({ url, lock: true })` so their clicks elsewhere can't redirect your writes.
- If the design system lives in a **published library** (another file), get its file key from the user or the library URL. You'll pass it as `libraryFileKeys` in steps 3 and 6.
- If any call fails with a connection or timeout error, use the `troubleshoot-connection` skill.

## 2. Inventory the system (read only)

Do just enough to know what exists. Don't dump everything.

- Overview: `figma_get_design_system_summary` gives categories, counts and collection names.
- Components: `figma_search_components({ query, limit: 25 })` for the active file, or add `libraryFileKey` for a published library. `figma_get_library_components({ libraryFileKey, query })` returns component sets with their **variant keys**. Instantiate variant keys, not the set key.
- Variables: `figma_get_variables({ format: "filtered", collection, namePattern, verbosity: "inventory" })` returns local variable names and IDs. Ask for values (`resolveAliases: true`) only for the narrow set you are comparing. For library variables, call `figma_get_library_variables({ libraryName?, collectionName?, resolvedType? })`, then `figma_import_library_variable({ variableKey })` for each one you'll bind. The returned local `id` is what you bind.
- Text styles: `figma_get_text_styles` gives style IDs and names.
- When you need everything at once on a small system, use `figma_get_design_system_kit({ include: ["components","tokens","styles"], format: "compact" })`.

Node IDs go stale between sessions. Re-search every session, and never reuse IDs from earlier conversations.

## 3. List the needs and their parts, then resolve them

Break the request into plain-language UI needs, one per element, e.g. `["primary button", "text input", "date picker", "user avatar", "pricing card"]`. Include everything the request implies a person would expect, such as pagination under a long table, but nothing decorative it didn't ask for ("a footer would be nice").

For any need whose content matters, list its **parts**: an "article preview card" needs `image`, `title`, `excerpt`; a "watchlist table" needs `pagination`; a "profile header" needs `avatar`, `name`, `action button`.

```
figma_resolve_components({
  needs: [...],
  parts: [{ need: "article preview card", parts: ["image", "title", "excerpt"] }],
  libraryFileKeys: ["<library key>"],   // omit to search the active file only
  fileKey: "<file key>",                 // when the system lives in a specific open file
  askUser: true
})
```

Each item comes back with `status` (`matched` | `possible` | `gap`) and an `action`:

| action | What you do |
|---|---|
| `build-with-component` | Instantiate exactly that `component`: its `defaultVariant` key and nodeId for a set, else its own. If it has `missingParts`, add a gap note for each part next to the instance (step 5). |
| `placeholder` | The system lacks it. Put a gap note named `placeholderName` in the spot where it belongs (step 5). |
| `skip` | The person said to leave it out. Build nothing. |
| `build-with-candidate` | No component is named for it, and `candidates` lists the nearest ones (text components for text content, a general component for a missing specific one). Build with the one that fits and say which and why. |
| `ask-user` | An unclear match. Settle it before building (step 4). |

A part with status `unverified` could not be confirmed: it may fit a slot the component has (`foundIn` names it), or the component's layers could not be read (library-only, or too large). Check it before relying on it: `figma_get_component_details` lists a local component's properties and slots, and the layer listing in step 5 shows what is inside one. A part with `separateComponent` is built with that component, in the slot or beside the instance, and gets no gap note.

Follow the result's `rules` array. If the tool returns an `error` saying no components were found, that's a setup problem (wrong file, missing library key or token), **not** "everything is a gap". Fix the source and re-run.

## 4. Settle unclear matches: check first, ask only when it's a real toss-up

Missing items don't need a decision: they become gap notes. Unclear matches (`ask-user`) need one, but most can be settled by looking. A gap note for something the system can do is a defect, just as much as a fake is.

For each `ask-user` item, look at its top candidates with `figma_get_component_details` (inspect toolset): description, properties, variants, slots.
- **One candidate clearly fits** the need and its purpose. For example, a general Card for a stat card or an article preview (its slots or properties hold the content), or Input or Input Stepper for a quantity field. Use it, and say in your report which component you chose and why.
- **Two or more fit equally well, or none clearly does:** that's the person's call. A component made for something else is not a fit, e.g. a Badge as a stat card, or a single "Pagination Item" as pagination.

If any item is still unsettled, build nothing yet and ask:

```
Before I build, these have more than one possible component:
- <need> — candidates: "<name>" (score <n>), "<name>" (score <n>)

For each one: use a candidate, mark it with a gap note, or leave it out?
```

Wait for the answer, then re-run `figma_resolve_components` (the decisions come back as actions). If nobody can be asked (an unattended run), don't guess: put the item's `fallbackNote` there as a gap note and say so in your report. If the person has already said to mark anything still unclear with a note, pass `onUnclear: "placeholder"` — after you've checked the candidates as above, not instead of it.

## 5. Build only with approved parts

**Build a section per call, not a node per call.** Every tool call re-sends the whole conversation, so 40 small calls cost far more than 5 larger ones. Once resolve and the token lookups have given you the ids, build each section (header, KPI row, table area…) with **one** `figma_execute` script. Keep the single-purpose tools named below for one-off fixes after the audit. `figma_bind_tokens` is still the safest way to bind one node, because it refuses names that don't exist.
- Pass `parentId` (the root frame or section, or the target page for the root itself): `figma_execute({ code, parentId })`. Everything the Plugin API creates starts on the page that happens to be open in Figma, which may be someone else's; with `parentId` the new top-level nodes are moved to yours when the script ends, and the open page is never switched. Don't re-parent node by node, and don't call `figma.setCurrentPageAsync()`.
- Use only what earlier steps returned: component variant keys/node ids from resolve, variable ids from `figma_get_variables`, text style ids from `figma_get_text_styles`. A value you didn't look up is a value you invented.
- Inside the script:
  - **Instances:** `(await figma.getNodeByIdAsync(variantNodeId)).createInstance()`, or `figma.importComponentByKeyAsync(key)` for library components. Set content with `instance.setProperties({...})`, using the names from `componentProperties`.
  - **Text with no property:** find the text layer in the instance and load its font before writing: `const t = instance.findOne(n => n.type === "TEXT" && n.name === "label"); await figma.loadFontAsync(t.fontName); t.characters = "Save";`. Without the font loaded the assignment throws an error. If `t.fontName` is `figma.mixed`, load every font from `t.getRangeAllFontNames(0, t.characters.length)`.
  - **Layout frames:** auto layout, with spacing bound via `frame.setBoundVariable("itemSpacing", variable)`. The same goes for padding fields and corner radii.
  - **Colors:** `figma.variables.setBoundVariableForPaint(paint, "color", variable)`.
  - **Text:** `await text.setTextStyleIdAsync(styleId)` after loading its font.
- Return only ids and names, e.g. `{ header: "12:3", kpis: ["12:7", …] }`. Not node dumps: whatever a script returns enters the conversation.
- Make it re-runnable. Find or create the section by name, and on failure remove what it created before retrying (scripts can time out and keep running, so check the page before a retry).
- Define helpers and id maps once. Variables don't survive a call, but a property on `globalThis` does, until the plugin restarts, so past the end of your build. Name the key for this build, from the target frame and the time: under a fixed key the check below passes on an earlier build's ids. First script: `globalThis.__gen_<frame>_<time> = { ids, mk, txt }` (functions and id strings only, never nodes). Every later script starts with `const H = globalThis.__gen_<frame>_<time>; if (!H) return { error: "helpers missing: re-send the setup script" };`.

The audit in step 6 checks a script-built section exactly like a tool-built one, so no component or token shortcut gets past it.

**Placement.** Take a screenshot of the page first (`figma_capture_screenshot`) to find clear space. Put the work in a named Section or top-level Frame, below or beside existing content and never overlapping it. Reuse a page that already exists rather than creating a duplicate.

**Structure** (one-off: `figma_create_child`, `figma_set_layout`). Use FILL for content that should stretch; hug-everything layouts end up lopsided. Name layout frames by **role**: "Header", "Main column", "Row 1", "Actions". **Don't** name one exactly like a component ("Card", "Button", "Tabs"): the audit fails that as a hand-built imitation. A name that only contains a component word ("Card grid", "Sidebar") is a warning when the system has that component and the frame holds no instance of it, and just a note otherwise.

**Components.**
- Pick the variant you need rather than restyling an instance: style overrides on instances get reported. One-off: `figma_instantiate_component({ componentKey, nodeId, variant, parentId })` with the resolve result's `defaultVariant` key and nodeId for a set (variant keys, never the set key). Always pass both.
- Set content through component properties where the component has them: `figma_set_instance_properties({ nodeId, properties: { Label: "Save", "Show Icon": false } })`. `figma_get_component_details` lists a component's properties.
- Many components expose **no text property** for some or all of their text. Then edit the text layer inside the instance: `figma_set_text({ nodeId: "<the text layer's id>", text })` loads the fonts and sets it. That is a normal Figma text override, it works, and the audit doesn't count it as a style override. Change the words only: not the font, size, colour or the layer structure.
- To see inside the components you chose, read them all in one read-only script, one line per layer: type, name, text, size, `layoutSizingHorizontal`/`Vertical`, `textAutoResize`, `constraints`, `layoutPositioning`, hidden, `componentPropertyReferences`, and a nested instance's component (`await n.getMainComponentAsync()`). Print values as whole words (FIXED and FILL share an initial). Before you set an instance's width, check which layers follow it: sizing and `textAutoResize` in auto layout, `constraints` for an ABSOLUTE layer or a parent without auto layout. FIXED is often right (an icon): plan widths around the layers that hold your copy, or report them.
- A component can depend on a variable mode other than the theme (the summary's `tokens.collectionModes` lists them), and arrive without its border or padding. Set that mode on the wrapping frame (`frame.setExplicitVariableModeForCollection(collection, modeId)`), not as overrides on the instance.

**Tokens, never raw values.** Everything outside an instance must be bound, the root frame's fill too (or leave it empty). If you need a color and no variable exists for it, that's a gap: report it, don't pick a hex. Don't hand-set fontSize or fontFamily. One-off:
- `figma_set_fills` and `figma_set_strokes` take a `variableId` on each paint: `fills: [{ type: "SOLID", variableId: "VariableID:…" }]`.
- `figma_bind_tokens({ nodeId, bindings: { padding: "space/md", gap: "space/sm", cornerRadius: "radius/lg" } })`, or `{ nodeId, textStyle: "<style name>" }` on a text node, by name or id. It never creates tokens: a field it can't bind comes back in `failed` with the closest real names. Pick from those only if one is clearly intended; otherwise it's a missing token. Tell the user.

**Gap notes**, for items whose action is `placeholder` and for each `missingParts` entry:
- **Where:** in the exact spot the missing element belongs. Pagination goes under the table it pages; a missing card image goes above the card's content; a missing chart goes in the chart's panel. A part gap sits beside its instance, with both wrapped in a layout frame named by role ("Article 1").
- **What:** one frame named exactly `placeholderName` (e.g. `GAP: pagination`, `GAP: article preview card — image`), roughly the missing element's size, holding one text layer. Start the text from `placeholderNote` and add what it would hold for *this* request, e.g. "Pagination for the 48-row watchlist goes here. The design system has no pagination component."
- **Look:** plain and clearly not the real thing. Bind its fill, stroke, spacing and text style to system variables like everything else. Don't draw a fake of the missing element.
- **Never** use a gap note for something the system has. The audit fails a note that stands in for an existing component.

**Missing tokens:** if no variable or style exists for a value you need, leave that property unset (no raw value), add a Figma annotation on the node naming the missing token (`figma_set_annotations`), and list it in your report.

## 6. Audit, look, fix (max 3 rounds)

```
figma_audit_adherence({ nodeId: "<root frame>", libraryFileKeys: ["<library key>"], minScore: 90 })
figma_capture_screenshot({ nodeId: "<root frame>" })
figma_lint_design({ nodeId: "<root frame>", rules: ["wcag"] })
```

- `pass: false` with errors means you have work to do:
  - `imitates-component`: swap the layer for an instance.
  - `new-component`: delete it and use an existing component, or report the gap.
  - `off-system-component`: replace it with the library's component.
  - `missing-main-component`: re-instantiate.
- Warnings:
  - `hardcoded-*`: bind to a variable or style.
  - `hand-drawn-vector`: use the system's icon component.
  - `looks-hand-built`: the system has the `component` it names. Replace the frame with an instance if that's what it is, or rename it if it's really just layout. At **info** level it's a match on the layer name only (the system has no such component): leave a layout frame as it is.
- Info: `style-override` means a layer inside an instance was restyled away from what its component defines; `layers` names it and what changed. Switch to a variant if one exists. Picking a variant on a nested instance, or swapping an icon, is not reported, so never drop a correct icon or state to clear this note.
- Check the screenshot for alignment, padding balance, FILL vs HUG, and overlaps — and for readability. The adherence score can be 100 while text is unreadable: components follow the theme's variable mode (often dark), so a root frame with no background shows light text on a white canvas. Give the root a surface fill bound to the system's background variable so it follows the same mode. Fix every WCAG contrast finding from `figma_lint_design` on layers you built. A finding with `definedBy` belongs to that component (its border, its text colour): try another variant, and otherwise report it. Don't override the instance to clear it. `designSystemIssues` in the lint result are the library's to fix; list them in your report and leave the instances alone.
- A component that doesn't stretch or behave as needed (e.g. an inner field that hugs) is a finding about the component. Report it; don't override its internals.
- If a fix would require inventing something, mark it with a gap note instead.
- `gap-unexplained`: say in the note what goes there and why it's missing. `gap-but-component-exists`: replace the note with that component.
- A truncated audit never passes. Audit a smaller frame or raise `maxNodes`.

If it still fails after 3 rounds, stop and report the remaining findings. Don't loosen `minScore`.

## 7. Hand off for grading

Don't grade your own work. Use the `grade-generation` skill: an independent grader gets the original request, the root `nodeId`, the file and the library keys, and nothing else.

Then report to the person: what you built (root nodeId), the components used, every gap note (missing components and missing parts) with where it sits, any missing tokens, and anything left out at their request.

## Never

- Hand-build a look-alike of a component (a frame styled like a button, card, input, tab bar…).
- Create a new component or component set inside the composition.
- Use a raw hex, rgb or px value where a variable or style exists, or invent a token when none does.
- Hand-draw icons, logos or illustrations with vectors. A missing icon is a gap to report like any other; draw or import one (`figma_import_svg`) only when the person asks for it (enable the `assets` toolset and call `figma_import_svg` by name; `figma_call` won't run it).
- Swap in a "close enough" component without the person approving it.
- Fill a gap silently: drop the missing piece without a note, or fake it.
- Add elements the request didn't ask for.
- Leave partial artifacts behind after a failed attempt. Delete them before retrying (`figma_delete_node`).
