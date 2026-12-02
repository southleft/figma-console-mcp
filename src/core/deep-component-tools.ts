/**
 * Deep Component Extraction MCP Tool
 *
 * Provides unlimited-depth component tree extraction via the Desktop Bridge
 * Plugin API. Returns full visual properties, resolved design token names,
 * instance references (mainComponent), prototype reactions, and annotations
 * at every level of the tree.
 *
 * This complements figma_get_component_for_development (REST API, depth 4)
 * with deeper, richer data when the Desktop Bridge plugin is connected.
 */

import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { createChildLogger } from "./logger.js";

const logger = createChildLogger({ component: "deep-component-tools" });

/**
 * What the extracted tree really holds for instances, so the tool's note
 * describes the data instead of promising it:
 *   resolved — instances carrying a mainComponent object
 *   missing  — mainComponent: null (main component deleted or unreadable)
 *   absent   — no mainComponent field at all: a Desktop Bridge plugin from
 *              before the field was read with getMainComponentAsync
 * Hidden instances are stubs (id/name/type only) and aren't counted.
 */
export function countInstanceReferences(tree: unknown): {
	instances: number;
	resolved: number;
	missing: number;
	absent: number;
} {
	const out = { instances: 0, resolved: 0, missing: 0, absent: 0 };
	const stack: unknown[] = [tree];
	while (stack.length) {
		const n = stack.pop() as Record<string, any> | null | undefined;
		if (!n || typeof n !== "object") continue;
		if (n.type === "INSTANCE" && n._hidden !== true) {
			out.instances++;
			if (!("mainComponent" in n)) out.absent++;
			else if (n.mainComponent && typeof n.mainComponent === "object") out.resolved++;
			else out.missing++;
		}
		if (Array.isArray(n.children)) for (const c of n.children) stack.push(c);
	}
	return out;
}

/** The sentence about mainComponent in the tool's note, from the actual counts. */
export function instanceReferenceNote(tree: unknown): string | null {
	const c = countInstanceReferences(tree);
	if (c.instances === 0) return null;
	if (c.absent === c.instances) {
		return `mainComponent is missing on all ${c.instances} INSTANCE nodes: the Desktop Bridge plugin running in Figma predates it. Re-import the plugin's manifest.json (Plugins > Development > Import plugin from manifest) to update, then re-run.`;
	}
	const base =
		"Visible INSTANCE nodes include mainComponent (name, key, and componentSetName/componentSetKey for a variant).";
	const unresolved = c.missing + c.absent;
	return unresolved > 0
		? `${base} ${unresolved} of ${c.instances} have none (mainComponent: null — the main component is missing or unavailable).`
		: base;
}

export function registerDeepComponentTools(
	server: McpServer,
	getDesktopConnector: () => Promise<any>,
): void {
	server.registerTool(
		"figma_get_component_for_development_deep",
		{
			description:
				"Get a deeply nested component tree with full visual properties, resolved design token names, instance references, prototype interactions, and annotations at every level. Uses the Desktop Bridge Plugin API for unlimited depth traversal — essential for complex components like data tables, nested menus, date pickers, and compound form fields where the standard depth-4 REST API tool misses deeper structure. Returns boundVariables resolved to actual token names (not just IDs), mainComponent references for INSTANCE nodes, and reactions for interaction states. Requires Desktop Bridge plugin. For simpler components (depth ≤ 4), use figma_get_component_for_development instead.",
			inputSchema: z.object({
				nodeId: z
					.string()
					.describe("Component node ID to extract (e.g., '695:313')"),
				depth: z
					.preprocess(
						(v) => (typeof v === "string" ? Number(v) : v),
						z.number().optional().default(10),
					)
					.describe(
						"Maximum tree depth to traverse (default: 10). Pass 0 (or a negative value) for UNLIMITED depth — traverses the entire subtree. Unlimited/large results can be big; target a specific child node if the payload is unwieldy.",
					),
				css: z
					.boolean()
					.optional()
					.describe("Also return Figma's generated CSS (as Dev Mode shows it) for the node and up to 40 of its layers."),
			}),
		},
		async ({ nodeId, depth = 10, css = false }) => {
			try {
				// depth <= 0 => unlimited (no clamp); positive values pass through as-is.
				const unlimited = depth <= 0;
				const effectiveDepth = unlimited ? 0 : Math.max(depth, 1);
				const depthLabel: number | string = unlimited
					? "unlimited"
					: effectiveDepth;
				logger.info({ nodeId, depth: depthLabel }, "Deep component extraction");

				const connector = await getDesktopConnector();
				const result = await connector.deepGetComponent(nodeId, effectiveDepth);

				if (!result || result.success === false) {
					throw new Error(result?.error || "Failed to extract component");
				}

				const data = result.data || result;

				// Measure response size and warn if large
				const responseJson = JSON.stringify(data);
				const sizeKB = Math.round(responseJson.length / 1024);

				let cssByNode: Record<string, unknown> | undefined;
				if (css) {
					const r = await connector.executeCodeViaUI(
						`const root = await figma.getNodeByIdAsync(${JSON.stringify(nodeId)});
if (!root) return { error: "not found" };
const out = {}; const queue = [root];
while (queue.length && Object.keys(out).length < 40) {
  const n = queue.shift();
  if (typeof n.getCSSAsync === "function") { try { out[n.id] = { name: n.name, css: await n.getCSSAsync() }; } catch (e) {} }
  if ("children" in n) queue.push(...n.children);
}
return out;`,
						30000,
					);
					const v = r && typeof r === "object" && "result" in r ? r.result : r;
					if (v && typeof v === "object" && !v.error) cssByNode = v;
				}

				const response: any = {
					nodeId,
					component: data,
					...(cssByNode ? { css: cssByNode } : {}),
					metadata: {
						purpose: "deep_component_development",
						treeDepth: depthLabel,
						responseSizeKB: sizeKB,
						variablesResolved: data._variableMapSize || 0,
						note: [
							`Deep component tree extracted via Plugin API (depth ${depthLabel}).`,
							"boundVariables are resolved to token names, collections, and codeSyntax.",
							instanceReferenceNote(data),
							"Use this data to generate production-quality, token-aware, accessible code.",
							sizeKB > 200
								? "Response is large — consider targeting a specific child node for deeper analysis."
								: null,
						]
							.filter(Boolean)
							.join(" "),
					},
				};

				return {
					content: [
						{
							type: "text" as const,
							text: JSON.stringify(response),
						},
					],
				};
			} catch (error) {
				const message = error instanceof Error ? error.message : String(error);
				logger.error({ error }, "Deep component extraction failed");

				return {
					content: [
						{
							type: "text" as const,
							text: JSON.stringify({
								error: "deep_component_failed",
								message: `Cannot extract deep component. ${message}`,
								hint: "This tool requires the Desktop Bridge plugin to be running in Figma. For REST API fallback (depth 4), use figma_get_component_for_development.",
							}),
						},
					],
					isError: true,
				};
			}
		},
	);

	// -----------------------------------------------------------------------
	// Tool: figma_analyze_component_set
	// -----------------------------------------------------------------------
	server.registerTool(
		"figma_analyze_component_set",
		{
			description:
				"Analyze a Figma COMPONENT_SET to extract variant state machine and cross-variant diffs for code generation. Returns: (1) variant axes (size, state) with all values, (2) CSS pseudo-class mappings for interaction states (hover→:hover, focus→:focus-visible, disabled→:disabled, error→[aria-invalid]), (3) visual diff from default state per variant (only changed properties — fill/stroke as token or hex, gradient, image and paint opacity, stroke weight, text color, opacity, effects, corner radius, size, child layers, visibility, the variant's own fill/stroke/opacity/radius (`variantFill`, `variantStroke`, `variantOpacity`, `variantRadius`), auto-layout (`layout`) and swapped spacing/size tokens (`tokens`), plus `layers`: changes to nested layers keyed by layer path such as 'Icons/Radio › Icon' — instance swaps, size, free position, rotation, vector shape, label text and typography), (4) component property definitions mapped to code props (BOOLEAN→boolean, TEXT→string, INSTANCE_SWAP→slot/ReactNode), and (5) slots — Figma SLOT properties (name, preferredValues = the components a slot accepts, and limitViolations) to implement as named slots / children props (React {children} or named ReactNode; Web Components <slot name>). Use this on the parent COMPONENT_SET node, not individual variants. Requires Desktop Bridge plugin.",
			inputSchema: z.object({
				nodeId: z
					.string()
					.describe(
						"COMPONENT_SET node ID (the parent of all variants, e.g., '214:274')",
					),
			}),
		},
		async ({ nodeId }) => {
			try {
				logger.info({ nodeId }, "Analyzing component set");

				const connector = await getDesktopConnector();
				const result = await connector.analyzeComponentSet(nodeId);

				if (!result || result.success === false) {
					throw new Error(result?.error || "Failed to analyze component set");
				}

				const data = result.data || result;

				return {
					content: [
						{
							type: "text" as const,
							text: JSON.stringify({
								nodeId,
								analysis: data,
								metadata: {
									purpose: "variant_state_machine",
									note: "Use cssMapping to implement interaction states as CSS pseudo-classes/attributes. diffFromDefault shows only what changes per variant — apply as style overrides. componentProps maps to your component's TypeScript interface.",
								},
							}),
						},
					],
				};
			} catch (error) {
				const message = error instanceof Error ? error.message : String(error);
				logger.error({ error }, "Component set analysis failed");

				return {
					content: [
						{
							type: "text" as const,
							text: JSON.stringify({
								error: "analyze_component_set_failed",
								message: `Cannot analyze component set. ${message}`,
								hint: "This tool requires the Desktop Bridge plugin and a COMPONENT_SET node ID (not an individual variant). Use figma_search_components to find component sets.",
							}),
						},
					],
					isError: true,
				};
			}
		},
	);
}
