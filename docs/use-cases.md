---
title: "Use Cases"
description: "Real-world scenarios for design system extraction, component implementation, accessibility scanning, and AI-assisted design creation."
---

# Use Cases & Scenarios

This guide shows real-world scenarios for using Figma Console MCP in your workflow.

## 🎨 Design System Extraction

### Scenario 4b: Extract Full Design System for AI Code Generation

**Your situation:** You want to feed your design system to an AI code generator (Lovable, v0, Replit, Cursor) so it builds with your actual tokens, components, and styles instead of generic defaults.

**What to say:**

```
"Use figma_get_design_system_kit to extract my full design system from file key abc123, then use those tokens and component specs to build a signup page"
```

**What happens:**
1. AI calls `figma_get_design_system_kit` — gets tokens, components, and styles in one call
2. Receives visual specs (exact colors, padding, typography, layout) for each component
3. Uses actual token values (light/dark modes) instead of hardcoded values
4. Builds the page using your real design system variables

**Variations:**
- "Extract only my tokens and styles" → `include: ["tokens", "styles"]`
- "Get my Button and Card components with images" → `componentIds: ["1:234", "5:678"]` + `includeImages: true`
- "Just get an inventory of what's in my design system" → `format: "compact"`

**Why use this instead of individual tools:** One call replaces `figma_get_variables` + `figma_get_component` + `figma_get_styles`, keeps the AI context window clean, and includes visual specs that individual tools don't provide.

---

### Scenario 5: Extract Design Tokens

**Your situation:** You need to extract all design variables from your Figma design system.

**What to say:**

```
"Get all design variables from https://figma.com/design/abc123 and export them as CSS custom properties"
```

**What happens:**
1. AI extracts all variables using Figma API
2. Formats them as CSS custom properties
3. Provides organized, ready-to-use CSS code

**Example output:**
```css
:root {
  /* Colors */
  --color-primary-default: #4375FF;
  --color-primary-hover: #2563EB;

  /* Spacing */
  --spacing-xs: 4px;
  --spacing-sm: 8px;

  /* Typography */
  --font-size-body: 16px;
  --line-height-body: 24px;
}
```

---

### Scenario 6: Generate Tailwind Config

**Your situation:** You want to sync your Figma variables to Tailwind CSS.

**What to say:**

```
"Get variables from https://figma.com/design/abc123 and export as Tailwind config"
```

**What happens:**
1. AI extracts variables
2. Converts to Tailwind format
3. Provides `tailwind.config.js` code

---

### Scenario 7: Audit Design System Usage

**Your situation:** You want to see which components are using specific design tokens.

**What to say:**

```
"Get all variables from my design system and show me where each one is used"
```

**What happens:**
1. AI extracts variables with enrichment enabled
2. Shows usage analysis
3. Lists which styles/components use each variable

---

## 🔧 Component Implementation

### Scenario 8: Implement Component from Figma

**Your situation:** You need to implement a Tooltip component from your design file.

**What to say:**

```
"Get the Tooltip component from https://figma.com/design/abc123?node-id=695-313 and help me implement it in React"
```

**What happens:**
1. AI fetches component data with visual reference image
2. Extracts layout, styling, and property information
3. Helps you implement with accurate spacing, colors, and behavior

**AI will provide:**
- Component image for visual reference
- Layout properties (padding, spacing, auto-layout)
- Color and typography specs
- Implementation guidance

---

### Scenario 9: Get Component Specifications

**Your situation:** You just need the specs for a component, not implementation help.

**What to say:**

```
"Get visual reference and layout specs for the Button component at node-id=123:456"
```

**What happens:**
1. AI renders component as high-res image
2. Extracts layout measurements
3. Lists color values and typography
4. You implement it yourself with accurate specs

---

### Scenario 10: Compare Multiple Component Variants

**Your situation:** You have a Button component with Primary, Secondary, and Tertiary variants.

**What to say:**

```
"Get component data for these three button variants: node-id=1:2, node-id=1:3, node-id=1:4. Show me the differences"
```

**What happens:**
1. AI fetches all three variants
2. Compares their properties
3. Highlights what changes between variants (colors, borders, padding, etc.)

---

### Scenario 10b: Connect Components to Code with Code Connect

**Your situation:** Dev Mode and AI-generated code should use your real React components, not markup recreated from the design.

**What to say:**

```
"Connect the Button component set to src/components/Button.tsx with Code Connect, audit it, and do a publish dry run"
```

**What happens:**
1. `figma_generate_code_connect` reads the Button's Figma properties and the code component's props, maps them (`Size=Large` → `size="lg"`), and shows the mapping and anything unmatched before writing `Button.figma.ts`
2. `figma_audit_code_connect` checks coverage and drift against the library
3. `figma_publish_code_connect` runs a dry run with your repo's Code Connect CLI and returns a `planId`; publishing then needs your confirmation (Local Mode)

Later, when you implement a screen, `figma_get_code_connect_map` returns the mapped component and a snippet for each instance, so the code uses your components. See the [Code Connect guide](/code-connect).

---

## ✏️ Design Creation (Local Mode & Cloud Mode)

These scenarios require the Desktop Bridge plugin. In Local Mode, the plugin connects via WebSocket. In Cloud Mode, say "connect to my Figma plugin" first to pair via the cloud relay — then all the same prompts work from web-based AI clients like Claude.ai, v0, Replit, and Lovable.

### Scenario 11: Create Component Variants with Variables

**Your situation:** You want to create a complete button component set with multiple variants, sizes, and states—all bound to design system variables.

**Prerequisites:**
- Local mode with Desktop Bridge plugin running
- Design system variables defined (colors, spacing, radius)

**What to say:**

```
"Create a button component with:
- 4 types: primary, secondary, outline, ghost
- 3 sizes: small, medium, large
- 5 states: default, hover, active, focus, disabled

Bind the colors to my design system variables (piccolo for primary, beerus for secondary, etc.) and use the spacing/radius variables for padding and border-radius."
```

**What happens:**
1. AI loads required fonts
2. Creates individual component variants (60 total: 4×3×5)
3. Applies variable bindings for colors, padding, and border-radius
4. Combines into a component set
5. Calls `figma_arrange_component_set` to organize with labels and proper layout
6. Takes a screenshot to verify the result

**Follow-up prompts:**
- "Add descriptions to each variant"
- "Adjust the hover states to use darker colors"
- "Create a similar set for icon buttons"

---

### Scenario 12: Build a Design System from Scratch

**Your situation:** You're starting a new project and need to set up design system foundations.

**What to say:**

```
"Create a design system with:
1. A color variable collection with:
   - Primary colors (piccolo, beerus, goten)
   - Neutral colors (bulma, trunks, goku)
   - Semantic colors (success, warning, error)
2. A spacing variable collection with xs (4px) through 2xl (48px)
3. A radius variable collection with none, sm, md, lg, full

Then create a basic button component using these variables."
```

**What happens:**
1. AI creates variable collections
2. Adds variables with appropriate values
3. Creates a button component bound to the variables
4. Provides a screenshot of the result

---

### Scenario 13: Organize Existing Component Set

**Your situation:** You have a messy component set that needs proper organization with labels.

**What to say:**

```
"Find my 'Button' component set on the current page and arrange it with:
- Proper variant labels
- Purple dashed border container
- Full-width frame"
```

**What happens:**
1. AI finds the component set by name
2. Calls `figma_arrange_component_set` with your specifications
3. Variants are organized in a grid with row/column labels
4. Everything is wrapped in a properly styled container

---

### Scenario 14: Create Component with Auto-Layout

**Your situation:** You need a card component with proper auto-layout settings.

**What to say:**

```
"Create a card component with:
- Vertical auto-layout, 16px gap
- 24px padding all around
- Rounded corners (12px)
- Contains: image placeholder, title text, description text, action button
- Bind padding to my spacing variables"
```

**What happens:**
1. AI executes Plugin API code to create the frame
2. Sets up auto-layout with specified settings
3. Creates child elements (image, text, button)
4. Binds padding to design system variables
5. Converts to component

---

### Scenario 15: Add Documentation to Components

**Your situation:** You want to add descriptions to your components for design system documentation.

**What to say:**

```
"Add a description to my Button component explaining:
- When to use each variant
- Accessibility requirements
- Usage guidelines

Use markdown formatting."
```

**What happens:**
1. AI finds the Button component
2. Calls `figma_set_description` with markdown-formatted documentation
3. Description appears in Figma's component panel

---

### Scenario 16: Clone and Modify Existing Design

**Your situation:** You want to create variations of an existing component.

**What to say:**

```
"Clone my 'Card/Default' component 3 times and modify each:
1. 'Card/Compact' - reduce padding to 12px
2. 'Card/Featured' - add a colored top border
3. 'Card/Minimal' - remove the image placeholder"
```

**What happens:**
1. AI clones the component using `figma_clone_node`
2. Modifies each clone using node manipulation tools
3. Renames using `figma_rename_node`
4. Takes a screenshot to show all variations

---

### Scenario 17: Variable Mode Management (Local Mode & Cloud Mode)

**Your situation:** You need to add a dark mode to your design system variables. This works in both Local Mode and Cloud Mode (after pairing).

**What to say:**

```
"Add a 'Dark' mode to my colors collection and set up the dark mode values:
- piccolo: #60A5FA (lighter blue)
- beerus: #A78BFA (lighter purple)
- background: #1F2937 (dark gray)
- text: #F9FAFB (light gray)"
```

**What happens:**
1. AI finds the colors collection
2. Adds a new mode using `figma_add_mode`
3. Updates each variable with dark mode values using `figma_update_variable`
4. Confirms the changes

**Follow-up prompts:**
- "Show me all variables with their light and dark values"
- "Create a preview frame showing both modes"

---

### Scenario 18: Batch Component Creation

**Your situation:** You need to create a set of icon buttons with consistent styling.

**What to say:**

```
"Create icon button components for these actions:
- Edit (pencil icon)
- Delete (trash icon)
- Copy (duplicate icon)
- Share (share icon)

Each should have 3 sizes (24px, 32px, 40px) and use the same variable bindings as my regular buttons."
```

**What happens:**
1. AI creates each icon button variant
2. Applies consistent styling and variable bindings
3. Combines into a component set
4. Organizes with `figma_arrange_component_set`
5. Takes a final screenshot

---

### Scenario 19: Interactive Iteration Workflow

**Your situation:** You're creating a component and want to refine it based on visual feedback.

**What to say:**

```
"Create a navigation bar component with a logo, menu items, and a CTA button. After each step, show me a screenshot so I can give feedback."
```

**What happens:**
1. AI creates initial navigation structure → takes screenshot
2. You provide feedback ("make the menu items larger")
3. AI modifies → takes screenshot
4. Continue iterating until you're satisfied

This workflow leverages the screenshot feedback loop for precise design control.

---

## 📌 FigJam Diagrams (Local Mode & Cloud Mode)

These scenarios need a FigJam board open in Figma Desktop with the Desktop Bridge plugin running in it. In Local Mode the AI switches on the `figjam` toolset first.

### Scenario: User Flow Diagram from a Description

**Your situation:** You want the checkout flow on the team's planning board.

**What to say:**

```
"Draw our checkout user flow on this FigJam board: View cart, then a
'Has account?' decision that branches to Sign in or Guest checkout,
both leading to Enter shipping, Payment and Order confirmed."
```

**What happens:**
1. The AI writes the flow as a Mermaid flowchart
2. `figjam_generate_diagram` lays it out and draws it in one call, in its own section beside what's already on the board
3. The result maps each step's id to its FigJam node, so the AI can point at any step later

### Scenario: Keep a Diagram Current After the Team Edits It

**Your situation:** The team relabeled steps and added stickies to the diagram, and now the flow itself has changed.

**What to say:**

```
"The checkout flow now has an Apple Pay step before Payment. Update the
diagram, and keep what the team changed and added."
```

**What happens:**
1. `figjam_read_diagram` lists what people changed since the diagram was drawn, with Mermaid for its current state
2. The AI folds those changes into the source and adds the new step
3. `figjam_replace_diagram` redraws it in the same place. The stickies people added move into the new version, and you're asked to confirm because the board's version is replaced

### Scenario: Document a Whiteboard Sketch as Mermaid

**Your situation:** The team sketched an onboarding flow by hand, and you want it in the repo's docs.

**What to say:**

```
"Turn the flow in the 'Onboarding' section of this board into Mermaid I
can paste into our README."
```

**What happens:**
1. `figjam_read_diagram` reads the section: shapes, stickies, nested sections and connectors
2. It returns a Mermaid flowchart that always parses, plus a JSON graph that `figjam_generate_diagram` can draw again

See the [FigJam guide](figjam#diagrams-from-mermaid-or-json) for the diagram types and syntax.

---

## ☁️ Cloud Mode Workflows

These scenarios are for web-based AI clients (Claude.ai, v0, Replit, Lovable) that connect to Figma through the cloud relay. No local installation required — just the Desktop Bridge plugin running in Figma.

### Scenario: Connect Cloud AI to Figma (First Time)

**Your situation:** You're using Claude.ai (or v0, Replit, Lovable) and want to create or modify designs in Figma.

**What to say:**

```
"Connect to my Figma plugin so we can start designing"
```

or

```
"Pair with my Figma file"
```

**What happens:**
1. AI generates a 6-character pairing code (valid for 5 minutes)
2. You enter the code in the Desktop Bridge plugin's Cloud Mode section
3. The plugin connects to the cloud relay — you're paired
4. All Cloud Mode tools — including write/create tools — are now available through the cloud relay

**Follow-up prompts:**
- "Create a card component with an image, title, and description"
- "Update my primary color variable to #006699"
- "Show me what components are in this file"

---

### Scenario: Design System Extraction for AI Code Generators (Cloud)

**Your situation:** You're using v0, Replit, or Lovable and want your actual design tokens — not REST API snapshots that require an Enterprise plan.

**What to say:**

```
"Connect to my Figma file and extract my design system variables"
```

**What happens:**
1. AI generates a pairing code, you enter it in the plugin
2. Plugin API extracts ALL variables on any Figma plan (Pro, Org, or Enterprise)
3. AI receives full token data: colors, spacing, typography, with all mode values (Light/Dark/etc.)
4. You can now generate code using your real design system

**Why this matters:** The Figma REST API requires an Enterprise plan to access variables. Cloud Relay bypasses this limitation because the Desktop Bridge plugin uses the Plugin API, which works on all plans.

---

### Scenario: Update Design Tokens from Web Chat

**Your situation:** You're in a meeting, using Claude.ai on a laptop, and want to update a brand color across your design system.

**What to say:**

```
"Connect to Figma and change the primary brand color to #006699 across all modes"
```

**What happens:**
1. AI generates pairing code, you enter it in the Desktop Bridge plugin
2. AI reads your current variables to find the primary color
3. Updates the value across Light, Dark, and any other modes
4. Confirms the changes with the new values

---

### Scenario: Create Components from Web AI Client

**Your situation:** You're using Claude.ai to prototype a new component and want it created directly in Figma.

**What to say:**

```
"Connect to my Figma and create a notification toast with an icon, title text, and a dismiss button"
```

**What happens:**
1. AI generates pairing code, you enter it in the plugin
2. AI uses the plugin API to create a frame with auto-layout
3. Adds child elements (icon placeholder, title text, dismiss button)
4. Takes a screenshot to verify the result and show you what was created

---

## 🔍 Visual Debugging Workflows

### Scenario 20: Document Plugin State

**Your situation:** You want to show someone what your plugin looks like at a specific point.

**What to say:**

```
"Navigate to my plugin, take a full-page screenshot, and save it as 'plugin-error-state'"
```

**What happens:**
1. AI takes full-page screenshot
2. Saves with your custom filename
3. You can share the visual state with your team

---

### Scenario 21: Monitor Visual Changes

**Your situation:** Testing if plugin UI updates correctly.

**What to say:**

```
"Take a screenshot, then I'll make a change, then take another screenshot"
```

**What happens:**
1. AI takes "before" screenshot
2. You make your changes
3. AI takes "after" screenshot
4. You can compare the two states

---

## 🚀 Advanced Workflows

### Scenario 22: Full Design System Export

**Your situation:** Migrating from Figma to code.

**What to say:**

```
"Extract everything from my design system:
1. Get all variables and export as CSS
2. Get all text styles and export as Tailwind
3. Get all color styles as Sass variables
4. List all components"
```

**What happens:**
1. AI systematically extracts all design system data
2. Provides multiple export formats
3. Organizes everything for your codebase

---

### Scenario 23: Plugin Development Sprint

**Your situation:** Rapid plugin development with continuous debugging.

**Workflow:**

```
1. "Watch console for 5 minutes while I develop"
   → AI monitors in background

2. "Show me any errors from the last 2 minutes"
   → AI filters recent error logs

3. "Take a screenshot of current state"
   → Visual checkpoint

4. "Reload the plugin and clear console"
   → Fresh start

5. Repeat...
```

---

### Scenario 24: Design Token Migration

**Your situation:** Moving from Figma Styles to Variables.

**What to say:**

```
"Compare my old styles with new variables. Show me what changed and generate migration scripts"
```

**What happens:**
1. AI gets both styles and variables
2. Maps old → new
3. Identifies breaking changes
4. Suggests migration approach

---

## 💡 Tips for Effective Prompts

### ✅ Good Prompts

- **Be specific:** "Get the primary button component from https://figma.com/design/abc123?node-id=1:2"
- **Include URL:** Always provide your Figma file URL
- **State intent:** "...and help me implement it in React" (tells AI what you'll do with the data)
- **Request format:** "export as CSS" vs "export as Tailwind"

### ❌ Avoid Vague Prompts

- ❌ "Get my design system" (which file?)
- ❌ "Help with my plugin" (what specifically?)
- ❌ "Show me components" (which ones? what data?)

### 🎯 Pro Tips

1. **Chain operations:** "Navigate to X, watch console for 30s, then screenshot"
2. **Use filters:** "Show me only error logs from the last minute"
3. **Be specific about formats:** "Export as Tailwind v4 syntax"
4. **Request enrichment explicitly:** "Get variables with CSS exports and usage information"
5. **Cloud Mode — connect first:** Start by saying "pair with my Figma plugin" or "connect to Figma" before asking for design changes
6. **Use natural language:** You don't need to know tool names. Say "create a blue square" not "call figma_execute"

---

## 🔄 Integration with Other Tools

### With Figma's Official MCP Server

Figma's official MCP server provides design context for code generation, including all published Code Connect, and reads and writes the mappings stored in Figma. Console MCP generates, audits and publishes Code Connect from your repo, and can check the result against the design and the token set.

**Workflow:**
1. Generate component code with the official server's `get_design_context` (and Code Connect from either server, if your team uses it)
2. Ask Console MCP for the component's token names and values (`figma_get_component_for_development_deep` or `figma_get_variables`)
3. Replace any hardcoded values with tokens
4. Run `figma_check_design_parity` to confirm the implementation matches the Figma component

**Example:**
```
// Generated code contains a raw value
<Button className="bg-[#4375ff]">Click me</Button>

// Console MCP returns the bound token
--color-primary: #4375FF

// You refactor to the token
<Button className="bg-primary">Click me</Button>
```

---

## 📚 More Examples

See also:
- [Tool Documentation](tools) - Complete API reference for all 158 tools
- [Architecture Overview](architecture) - Understanding deployment modes
- [Example Prompts](https://github.com/southleft/figma-console-mcp#-example-prompts) - Quick prompt examples on GitHub
- [Troubleshooting](troubleshooting) - Solutions to common issues

---

## 🐛 Plugin Development & Debugging

<Warning>
**Limited availability.** Console monitoring currently captures logs from the Desktop Bridge plugin sandbox only. Monitoring a separate plugin's console is not supported — Figma allows only one plugin to run at a time, and each plugin has an isolated console. This was possible in earlier versions using Chrome DevTools Protocol (CDP) but is not compatible with the current WebSocket bridge architecture. We're exploring workarounds and will update this section when a solution is available.
</Warning>

### Scenario: Simple Plugin Debugging

**Your situation:** You're developing a Figma plugin and want to see console output from the Desktop Bridge plugin itself.

**What to say to your AI assistant:**

```
"Check the last 20 console logs"
```

**What happens:**
1. AI retrieves console logs from the Desktop Bridge plugin sandbox
2. Shows errors, warnings, and log statements with timestamps

**Follow-up prompts:**
- "Show me just the error logs"
- "What does this stack trace mean?"
- "Help me fix this error"

**Note:** These console tools capture output from the Desktop Bridge plugin (code.js), not from other plugins running in Figma. To debug a separate plugin, you would need to use Figma's built-in DevTools (Help → Debugging → Open DevTools) alongside the MCP tools.
