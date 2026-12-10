/**
 * Design-Code Parity Checker & Documentation Generator
 * MCP tools for comparing Figma design specs with code-side data
 * and generating platform-agnostic component documentation.
 */

import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { basename, dirname, isAbsolute, relative } from "node:path";
import type { FigmaAPI } from "./figma-api.js";
import { extractFileKey, withTimeout } from "./figma-api.js";
import { createChildLogger } from "./logger.js";
import { EnrichmentService } from "./enrichment/index.js";
import type { EnrichmentOptions, EnrichedComponent } from "./types/enriched.js";
import type {
	CodeSpec,
	ParityDiscrepancy,
	ParityActionItem,
	ParityCheckResult,
	ParityCategory,
	DiscrepancySeverity,
	CodeDocInfo,
	DocSections,
	DocGenerationResult,
	CompanyDocsContentEntry,
} from "./types/design-code.js";
import {
	buildDesignHistory,
	DEFAULT_HISTORY_VERSIONS,
	MAX_HISTORY_VERSIONS,
	type DesignHistoryResult,
} from "./history/component-history.js";
import {
	blobUrl,
	buildGitHistory,
	commitUrl,
	DEFAULT_GIT_LIMIT,
	MAX_GIT_LIMIT,
	resolveSourceRevision,
	type GitHistoryResult,
	type SourceRevision,
} from "./history/git-history.js";
import { formatHistorySection } from "./history/history-formatter.js";

const logger = createChildLogger({ component: "design-code-tools" });
const enrichmentService = new EnrichmentService(logger);

// ============================================================================
// Shared Helpers
// ============================================================================

// Re-exported from the shared diff module so existing imports continue to work.
export {
	figmaRGBAToHex,
	normalizeColor,
	numericClose,
} from "./diff/property-compare.js";
import {
	figmaRGBAToHex,
	normalizeColor,
	numericClose,
} from "./diff/property-compare.js";

/** Calculate parity score from discrepancy counts */
export function calculateParityScore(
	critical: number,
	major: number,
	minor: number,
	info: number,
): number {
	return Math.max(0, 100 - (critical * 15 + major * 8 + minor * 3 + info * 1));
}

/** Extract first solid fill color from Figma node */
function extractFirstFillColor(fills: any[]): string | null {
	if (!fills || !Array.isArray(fills)) return null;
	const solid = fills.find(
		(f: any) => f.type === "SOLID" && f.visible !== false,
	);
	if (!solid?.color) return null;
	return figmaRGBAToHex({
		...solid.color,
		a: solid.opacity ?? solid.color.a ?? 1,
	});
}

/** Extract first stroke color from Figma node */
function extractFirstStrokeColor(strokes: any[]): string | null {
	if (!strokes || !Array.isArray(strokes)) return null;
	const solid = strokes.find(
		(s: any) => s.type === "SOLID" && s.visible !== false,
	);
	if (!solid?.color) return null;
	return figmaRGBAToHex({
		...solid.color,
		a: solid.opacity ?? solid.color.a ?? 1,
	});
}

/** Extract text style properties from a Figma text node */
function extractTextProperties(node: any): {
	fontFamily?: string;
	fontSize?: number;
	fontWeight?: number;
	lineHeight?: number;
	letterSpacing?: number;
} {
	const style = node.style || {};
	const result: any = {};
	if (style.fontFamily) result.fontFamily = style.fontFamily;
	if (style.fontSize) result.fontSize = style.fontSize;
	if (style.fontWeight) result.fontWeight = style.fontWeight;
	if (style.lineHeightPx) result.lineHeight = style.lineHeightPx;
	if (style.letterSpacing) result.letterSpacing = style.letterSpacing;
	return result;
}

/** Extract spacing/layout properties from a Figma node */
function extractSpacingProperties(node: any): {
	paddingTop?: number;
	paddingRight?: number;
	paddingBottom?: number;
	paddingLeft?: number;
	gap?: number;
	width?: number;
	height?: number;
} {
	const result: any = {};
	if (node.paddingTop !== undefined) result.paddingTop = node.paddingTop;
	if (node.paddingRight !== undefined) result.paddingRight = node.paddingRight;
	if (node.paddingBottom !== undefined)
		result.paddingBottom = node.paddingBottom;
	if (node.paddingLeft !== undefined) result.paddingLeft = node.paddingLeft;
	if (node.itemSpacing !== undefined) result.gap = node.itemSpacing;
	if (node.absoluteBoundingBox) {
		result.width = node.absoluteBoundingBox.width;
		result.height = node.absoluteBoundingBox.height;
	}
	return result;
}

/** Map Figma font weight number to CSS font weight */
function figmaFontWeight(weight: number): number {
	// Figma already uses numeric weights
	return weight;
}

/** Split markdown by H2 headers for platforms that need chunking */
export function chunkMarkdownByHeaders(
	markdown: string,
): Array<{ heading: string; content: string }> {
	const chunks: Array<{ heading: string; content: string }> = [];
	const lines = markdown.split("\n");
	let currentHeading = "";
	let currentContent: string[] = [];

	for (const line of lines) {
		if (line.startsWith("## ")) {
			if (currentHeading || currentContent.length > 0) {
				chunks.push({
					heading: currentHeading,
					content: currentContent.join("\n").trim(),
				});
			}
			currentHeading = line.replace("## ", "").trim();
			currentContent = [];
		} else {
			currentContent.push(line);
		}
	}
	if (currentHeading || currentContent.length > 0) {
		chunks.push({
			heading: currentHeading,
			content: currentContent.join("\n").trim(),
		});
	}
	return chunks;
}

/**
 * Clean a raw Figma variant name like "Type=Image, Size=12" into "Image / 12".
 * Extracts just the values from "Key=Value" pairs, joined by " / ".
 */
/**
 * How many levels of a component's tree the doc tool fetches and walks. The REST
 * fetch counts from the requested node, so for a COMPONENT_SET one level is
 * spent on the variants themselves. Anything deeper is cut off by the API — and
 * REST returns a cut-off container as `children: []`, indistinguishable from an
 * empty frame, so the walkers report when they reach this limit.
 */
export const DOC_TREE_DEPTH = 8;

/** Depth used when the deep fetch fails or times out — the pre-1.40.3 behavior */
const SHALLOW_FETCH_DEPTH = 4;
const DEEP_FETCH_TIMEOUT_MS = 45_000;

const BOOLEAN_LIKE_VALUE = /^(true|false|yes|no|on|off)$/i;

export function cleanVariantName(rawName: string): string {
	// Match Key=Value pairs separated by comma/space
	const pairs = rawName.match(/(\w[\w\s]*)=([^,]+)/g);
	if (!pairs || pairs.length === 0) return rawName;

	const values = pairs.map((p) => {
		const eqIdx = p.indexOf("=");
		const value = p.slice(eqIdx + 1).trim();
		// "False" is not a name. A boolean-like value only means something next to
		// its property: "Is scrollable=False", "Hover / Is Selected=True".
		return BOOLEAN_LIKE_VALUE.test(value)
			? `${p.slice(0, eqIdx).trim()}=${value}`
			: value;
	});
	return values.join(" / ");
}

// ============================================================================
// Description Parser
// ============================================================================

/** Structured content extracted from a Figma component description */
interface ParsedDescription {
	/** The main overview/summary text */
	overview: string;
	/** "When to Use" bullet points */
	whenToUse: string[];
	/** "When NOT to Use" bullet points */
	whenNotToUse: string[];
	/** Content guidelines sections (title text, description text, etc.) */
	contentGuidelines: Array<{ heading: string; items: string[] }>;
	/** Accessibility notes */
	accessibilityNotes: string[];
	/** Any remaining unclassified content */
	additionalNotes: string[];
}

/**
 * Parse a Figma component description into structured sections.
 * Handles markdown-formatted descriptions with headers, bullet points, etc.
 */
export function parseComponentDescription(
	description: string,
): ParsedDescription {
	const result: ParsedDescription = {
		overview: "",
		whenToUse: [],
		whenNotToUse: [],
		contentGuidelines: [],
		accessibilityNotes: [],
		additionalNotes: [],
	};

	if (!description) return result;

	// Pre-process: split inline section headers onto their own lines.
	// Figma sometimes concatenates headers without newlines: "...sentence.When to Use\n- bullet..."
	// We detect known section header patterns appearing after sentence-ending chars (word, period, paren)
	// but NOT after markdown formatting like ** or ## to avoid breaking formatted headers.
	const inlineHeaderPatterns = [
		/(?<=[\w.)!?])(When\s+to\s+Use)/gi,
		/(?<=[\w.)!?])(When\s+NOT\s+to\s+Use)/gi,
		/(?<=[\w.)!?])(When\s+to\s+Not\s+Use)/gi,
		/(?<=[\w.)!?])(Don'?t\s+Use)/gi,
		/(?<=[\w.)!?])(Accessibility)/gi,
		/(?<=[\w.)!?])(Content\s+Requirements?)/gi,
		/(?<=[\w.)!?])(Content\s+Guidelines?)/gi,
		/(?<=[\w.)!?])(Writing\s+Guidelines?)/gi,
		/(?<=[\w.)!?])(Variants\b)/gi,
	];
	let normalized = description.replace(/\r\n/g, "\n");
	for (const pattern of inlineHeaderPatterns) {
		normalized = normalized.replace(pattern, "\n$1");
	}

	// Normalize line endings and split
	const lines = normalized.split("\n");

	type Section =
		| "overview"
		| "when_to_use"
		| "when_not_to_use"
		| "content"
		| "accessibility"
		| "other";
	let currentSection: Section = "overview";
	let currentContentHeading = "";
	const overviewLines: string[] = [];

	// Known plain-text section header patterns (for descriptions without markdown formatting)
	const plainTextHeaders: Array<{
		pattern: RegExp;
		section: Section;
		getHeading?: boolean;
	}> = [
		{ pattern: /^when\s+to\s+use$/i, section: "when_to_use" },
		{ pattern: /^when\s+not\s+to\s+use$/i, section: "when_not_to_use" },
		{ pattern: /^when\s+to\s+not\s+use$/i, section: "when_not_to_use" },
		{ pattern: /^don'?t\s+use$/i, section: "when_not_to_use" },
		{ pattern: /^do\s+not\s+use$/i, section: "when_not_to_use" },
		{ pattern: /^accessibility$/i, section: "accessibility" },
		{ pattern: /^a11y$/i, section: "accessibility" },
		{
			pattern: /^content\s*(requirements|guidelines)?$/i,
			section: "content",
			getHeading: true,
		},
		{
			pattern: /^writing\s*(guidelines)?$/i,
			section: "content",
			getHeading: true,
		},
		{
			pattern: /^copy\s*(guidelines)?$/i,
			section: "content",
			getHeading: true,
		},
		{ pattern: /^variants$/i, section: "other" },
	];

	// Detect Figma per-property documentation headers like:
	// "Show Left Icon: True – Purpose", "Badge Text – Purpose", "Nested Instance: Checkbox – Purpose"
	const propertyDocPattern = /[–-]\s*Purpose\s*$/i;

	for (const line of lines) {
		const trimmed = line.trim();

		// Detect section headers: bold text (**Header**), markdown headers (## Header), or plain text exact matches
		const markdownHeaderMatch = trimmed.match(
			/^(?:\*\*|#{1,6}\s*)(.+?)(?:\*\*)?$/,
		);
		const headerText = markdownHeaderMatch
			? markdownHeaderMatch[1].trim().replace(/\*\*/g, "")
			: null;

		// Check if this is a Figma per-property documentation block (e.g., "Show Left Icon: True – Purpose")
		// These should be routed to "other" to avoid polluting content guidelines and accessibility sections
		const rawTextForPropertyCheck = headerText || trimmed;
		if (propertyDocPattern.test(rawTextForPropertyCheck)) {
			currentSection = "other";
			continue;
		}

		// Check plain-text headers first (exact line matches for known patterns)
		let plainMatch: { section: Section; heading: string } | null = null;
		if (!headerText) {
			for (const ph of plainTextHeaders) {
				if (ph.pattern.test(trimmed)) {
					plainMatch = {
						section: ph.section,
						heading: ph.getHeading ? trimmed : "",
					};
					break;
				}
			}
		}

		// Resolve the effective header
		const effectiveHeader = headerText || plainMatch?.heading || null;
		const isHeader = headerText !== null || plainMatch !== null;

		if (isHeader) {
			// If we matched a plain-text header with a known section, use it directly
			if (plainMatch) {
				if (plainMatch.section === "content" && plainMatch.heading) {
					currentContentHeading = plainMatch.heading;
					result.contentGuidelines.push({
						heading: plainMatch.heading,
						items: [],
					});
				}
				currentSection = plainMatch.section;
				continue;
			}

			// Otherwise process the markdown header text
			const lower = (effectiveHeader || "").toLowerCase();
			if (lower.includes("when to use") && !lower.includes("not")) {
				currentSection = "when_to_use";
				continue;
			} else if (
				lower.includes("when not to use") ||
				lower.includes("when to not use") ||
				lower.includes("don't use") ||
				lower.includes("do not use")
			) {
				currentSection = "when_not_to_use";
				continue;
			} else if (
				lower.includes("accessibility") ||
				lower.includes("a11y") ||
				lower.includes("aria")
			) {
				currentSection = "accessibility";
				continue;
			} else if (
				lower.includes("content") ||
				lower.includes("title text") ||
				lower.includes("description text") ||
				lower.includes("button label") ||
				lower.includes("writing") ||
				lower.includes("copy")
			) {
				currentSection = "content";
				currentContentHeading = effectiveHeader || "";
				result.contentGuidelines.push({
					heading: effectiveHeader || "",
					items: [],
				});
				continue;
			} else if (currentSection === "overview") {
				// A header after overview text means we're moving to a new section
				currentSection = "other";
				// Check if this might be a content guideline sub-section
				if (
					lower.includes("title") ||
					lower.includes("description") ||
					lower.includes("label") ||
					lower.includes("variant")
				) {
					currentSection = "content";
					currentContentHeading = effectiveHeader || "";
					result.contentGuidelines.push({
						heading: effectiveHeader || "",
						items: [],
					});
					continue;
				}
			} else if (currentSection === "content") {
				// New sub-heading within content guidelines
				currentContentHeading = effectiveHeader || "";
				result.contentGuidelines.push({
					heading: effectiveHeader || "",
					items: [],
				});
				continue;
			}
		}

		// Skip empty lines (but don't change section)
		if (!trimmed) continue;

		// Skip horizontal rules
		if (/^---+$/.test(trimmed)) continue;

		// Extract bullet content
		const bulletMatch = trimmed.match(/^[-*•]\s*(.+)/);
		const content = bulletMatch ? bulletMatch[1] : trimmed;

		switch (currentSection) {
			case "overview":
				overviewLines.push(content);
				break;
			case "when_to_use":
				result.whenToUse.push(content);
				break;
			case "when_not_to_use":
				result.whenNotToUse.push(content);
				break;
			case "content": {
				const last =
					result.contentGuidelines[result.contentGuidelines.length - 1];
				if (last) last.items.push(content);
				break;
			}
			case "accessibility":
				result.accessibilityNotes.push(content);
				break;
			case "other":
				result.additionalNotes.push(content);
				break;
		}
	}

	result.overview = overviewLines.join(" ").trim();
	return result;
}

// ============================================================================
// Per-Variant Data Collection
// ============================================================================

/** A single solid color found on a node, with its bound token when there is one */
interface VariantColorEntry {
	hex: string;
	nodeName: string;
	variableId?: string;
	variableName?: string;
	/** For icon artwork: layer name of the icon instance this color belongs to */
	iconLabel?: string;
	/** The layer (or an ancestor) has `visible: false` — real design intent, but not painted */
	hidden?: boolean;
	/** Boolean property that shows the hidden layer (or its hidden ancestor) */
	shownWhen?: string;
	/** Nearest nested instance the layer lives in — tells same-named layers apart */
	owner?: string;
}

/** Color data collected from a specific variant */
interface VariantColorData {
	variantName: string;
	/**
	 * BACKGROUND fills only: the variant root's own fills or, when the root is
	 * transparent, a full-bleed background layer (see `backgroundLayer`). Never a
	 * descendant's color — an empty array means the variant has no background.
	 */
	fills: VariantColorEntry[];
	/** Layer name the background came from when it isn't the variant root itself */
	backgroundLayer?: string;
	/** Fills on non-text descendants that are neither the background nor part of an icon */
	descendantFills: VariantColorEntry[];
	/** Fills and strokes found inside a detected icon instance */
	iconColors: VariantColorEntry[];
	strokes: VariantColorEntry[];
	textColors: VariantColorEntry[];
	/** Shadows, blurs and layer opacity — `hex` holds the description */
	effects: VariantColorEntry[];
	icons: Array<{
		/** Main component name when resolvable, else the cleaned layer name */
		name: string;
		type: string;
		layerName?: string;
		/** INSTANCE_SWAP property driving this instance — the icon is a default, not fixed */
		swapProperty?: string;
		/** The icon layer is hidden in this variant (typically toggled by a boolean property) */
		hidden?: boolean;
	}>;
}

/**
 * Component metadata that ships alongside a REST `getNodes` document
 * (`nodes[id].components` / `.componentSets`), keyed by node id. Lets us name
 * the main component behind an INSTANCE without a Plugin API round-trip.
 */
export interface ComponentLookup {
	components?: Record<
		string,
		{ name?: string; componentSetId?: string } | undefined
	>;
	componentSets?: Record<string, { name?: string } | undefined>;
}

/** Typography data from a text node */
interface TextStyleData {
	nodeName: string;
	fontFamily: string;
	fontWeight: number;
	fontWeightName: string;
	fontSize: number;
	lineHeight: number;
	letterSpacing: number;
	variableBindings?: Record<string, string>;
	/** The text layer (or an ancestor) is hidden */
	hidden?: boolean;
	/** The layer mixes styles (e.g. a bolded word) — the values shown are its base style only */
	mixed?: boolean;
	/** Nearest nested instance the text lives in */
	owner?: string;
}

/**
 * id → token name. Two collections can each hold a variable with the SAME name
 * ("Primitive/2x" in both Spacing and Radius), which is ambiguous to paste into
 * code — those, and only those, are qualified with their collection. Every other
 * token keeps the plain name people already map to code.
 */
export function buildVariableNameMap(
	variables: any[],
	collections?: any[],
): Map<string, string> {
	const collectionNames = new Map<string, string>();
	if (Array.isArray(collections))
		for (const c of collections)
			if (c?.id && c?.name) collectionNames.set(c.id, c.name);
	const nameCounts = new Map<string, number>();
	for (const v of variables)
		if (v?.name) nameCounts.set(v.name, (nameCounts.get(v.name) ?? 0) + 1);
	const out = new Map<string, string>();
	for (const v of variables) {
		if (!v?.id || !v?.name) continue;
		const collection = collectionNames.get(v.variableCollectionId);
		out.set(
			v.id,
			(nameCounts.get(v.name) ?? 0) > 1 && collection
				? `${collection}/${v.name}`
				: v.name,
		);
	}
	return out;
}

/**
 * A code path as it may appear in published docs: repo-relative paths as given;
 * absolute local paths made relative to `root` when inside it, else reduced to
 * the file name — never the author's home directory layout.
 */
export function displayPath(path: string, root?: string): string {
	if (!isAbsolute(path)) return path;
	if (root) {
		const rel = relative(root, path);
		if (rel && !rel.startsWith("..") && !isAbsolute(rel)) return rel;
	}
	return basename(path);
}

/** The boolean component property that controls this layer's visibility, if any */
export function visibilityProperty(node: any): string | null {
	const ref = node?.componentPropertyReferences?.visible;
	return typeof ref === "string" ? stripPropertyIdSuffix(ref) : null;
}

/**
 * How to label a layer's visibility: "(hidden — shown when Is Focused = true)"
 * for a hidden layer a boolean property reveals, "(toggled by Show Icon)" for a
 * visible one it can hide, "(hidden)" otherwise. Empty for ordinary layers.
 */
export function visibilityNote(node: any): string {
	const prop = visibilityProperty(node);
	if (node?.visible === false)
		return prop ? `hidden — shown when ${prop} = true` : "hidden";
	return prop ? `toggled by ${prop}` : "";
}

/** The component an instance is made from — its component SET's name for a variant */
export function componentNameOf(
	instance: any,
	lookup: ComponentLookup = {},
): string {
	const comp = lookup.components?.[instance?.componentId];
	if (comp?.componentSetId) {
		const setName = lookup.componentSets?.[comp.componentSetId]?.name;
		if (setName) return setName;
	}
	return comp?.name ?? instance?.name ?? "instance";
}

/** "Tab Item (Is Selected=True)" — an instance, qualified by its variant */
export function describeInstance(node: any): string {
	const variantProps = Object.entries(node?.componentProperties ?? {})
		.filter(([, p]: [string, any]) => p?.type === "VARIANT")
		.map(([k, p]: [string, any]) => `${stripPropertyIdSuffix(k)}=${p.value}`);
	return variantProps.length > 0
		? `${node.name} (${variantProps.join(", ")})`
		: (node?.name ?? "instance");
}

/** Strip Figma's internal "#123:4" id suffix from a component property name */
function stripPropertyIdSuffix(rawName: string): string {
	return rawName.replace(/#\d+:\d+$/, "").trim();
}

/**
 * Human-readable name of the main component behind an instance/component id.
 * Variants resolve to "Set name (Value / Value)" since a bare "Size=16" is useless.
 */
export function resolveMainComponentName(
	componentId: string | undefined,
	lookup: ComponentLookup = {},
): string | undefined {
	if (!componentId) return undefined;
	const comp = lookup.components?.[componentId];
	if (!comp?.name) return undefined;
	const setName = comp.componentSetId
		? lookup.componentSets?.[comp.componentSetId]?.name
		: undefined;
	if (setName) return `${setName} (${cleanVariantName(comp.name)})`;
	return comp.name;
}

/**
 * Describe a visible paint as a table value. Solid paints are a hex; anything
 * else is named rather than dropped — silence would read as "nothing there".
 */
function describePaint(paint: any): string | null {
	if (!paint || paint.visible === false) return null;
	if (paint.type === "SOLID") {
		if (!paint.color) return null;
		return figmaRGBAToHex({
			...paint.color,
			a: paint.opacity ?? paint.color.a ?? 1,
		});
	}
	if (typeof paint.type === "string" && paint.type.startsWith("GRADIENT_")) {
		const kind = paint.type.replace("GRADIENT_", "").toLowerCase();
		const stops: any[] = Array.isArray(paint.gradientStops)
			? paint.gradientStops
			: [];
		const stopHexes = stops
			.filter((st) => st?.color)
			.map((st) => figmaRGBAToHex({ ...st.color, a: st.color.a ?? 1 }));
		const detail = stopHexes.length > 0 ? `: ${stopHexes.join(" → ")}` : "";
		return `${kind} gradient (${stops.length} stops${detail})`;
	}
	if (paint.type === "IMAGE") return "image fill";
	if (paint.type === "VIDEO") return "video fill";
	if (paint.type === "PATTERN") return "pattern fill";
	return typeof paint.type === "string"
		? `${paint.type.toLowerCase()} paint`
		: null;
}

/** Describe a visible effect (shadow / blur) as a table value */
function describeEffect(effect: any): string | null {
	if (!effect || effect.visible === false || typeof effect.type !== "string")
		return null;
	if (effect.type === "DROP_SHADOW" || effect.type === "INNER_SHADOW") {
		const color = effect.color
			? figmaRGBAToHex({
					...effect.color,
					a: effect.color.a ?? 1,
				}).toUpperCase()
			: "";
		// Scaled instances produce values like 0.39000001549720764
		const n = (v: number | undefined) => Math.round((v ?? 0) * 100) / 100;
		return `${effect.type === "DROP_SHADOW" ? "drop" : "inner"} shadow: x ${n(effect.offset?.x)} · y ${n(effect.offset?.y)} · blur ${n(effect.radius)} · spread ${n(effect.spread)}${color ? ` · ${color}` : ""}`;
	}
	const radius = Math.round((effect.radius ?? 0) * 100) / 100;
	if (effect.type === "LAYER_BLUR") return `layer blur ${radius}px`;
	if (effect.type === "BACKGROUND_BLUR") return `background blur ${radius}px`;
	return `${effect.type.toLowerCase().replace(/_/g, " ")} effect`;
}

/** Largest dimension (px) an instance-swap slot can have and still be treated as an icon */
const MAX_ICON_SLOT_SIZE = 64;

/**
 * Decide whether an INSTANCE is an icon, and name it.
 * Signals, any of which qualifies:
 *   - the layer name or the MAIN COMPONENT name mentions "icon"
 *   - the instance is driven by an INSTANCE_SWAP property and is icon-sized —
 *     covers slots with neutral layer names like "Leading Modifier"
 * The reported name is the main component (what's actually in the slot) when it
 * can be resolved, falling back to the cleaned layer name.
 */
function detectIconInstance(
	node: any,
	lookup: ComponentLookup,
): VariantColorData["icons"][number] | null {
	if (node.type !== "INSTANCE") return null;

	const layerName: string = node.name || "";
	const mainName = resolveMainComponentName(node.componentId, lookup);
	const swapRef = node.componentPropertyReferences?.mainComponent;
	const swapProperty =
		typeof swapRef === "string" ? stripPropertyIdSuffix(swapRef) : undefined;

	const box = node.absoluteBoundingBox || node.size;
	const width = box?.width ?? box?.x;
	const height = box?.height ?? box?.y;
	const iconSized =
		typeof width !== "number" || typeof height !== "number"
			? true
			: Math.max(width, height) <= MAX_ICON_SLOT_SIZE;

	const nameSaysIcon =
		/icon/i.test(layerName) || (mainName ? /icon/i.test(mainName) : false);
	if (!nameSaysIcon && !(swapProperty && iconSized)) return null;

	const cleanedLayerName =
		layerName.replace(/^icon\s*\/?\s*/i, "").trim() || layerName;
	// Many systems wrap the glyph: an "Icon (small)" instance whose only job is to
	// hold a swappable "MagnifyingGlass". The wrapper says nothing about WHICH icon
	// this is — the instance nested inside it does.
	const glyph = findNestedGlyphName(node, lookup);
	return {
		name: glyph || mainName || cleanedLayerName,
		type: "instance",
		layerName,
		...(swapProperty ? { swapProperty } : {}),
	};
}

/** Name of the first instance nested inside an icon wrapper (breadth-first, ≤3 levels) */
function findNestedGlyphName(
	icon: any,
	lookup: ComponentLookup,
): string | undefined {
	let level: any[] = Array.isArray(icon.children) ? icon.children : [];
	for (let depth = 0; depth < 3 && level.length > 0; depth++) {
		for (const child of level) {
			if (child.type === "INSTANCE") {
				const name = resolveMainComponentName(child.componentId, lookup);
				if (name) return name;
			}
		}
		level = level.flatMap((c) => (Array.isArray(c.children) ? c.children : []));
	}
	return undefined;
}

/** True when the node has at least one visible paint (solid, gradient, image…) */
function hasVisibleSolidFill(node: any): boolean {
	return (
		Array.isArray(node?.fills) &&
		node.fills.some((f: any) => describePaint(f) !== null)
	);
}

/**
 * When a variant's root is transparent, some systems paint the surface with a
 * dedicated full-bleed layer instead. Returns that layer: a visible, non-text,
 * non-instance direct child that covers the root's bounds (±1px) and has a
 * solid fill. Anything smaller (an icon, a dot, a divider) is NOT a background.
 */
function findBackgroundLayer(root: any): any | null {
	if (hasVisibleSolidFill(root)) return null;
	const rootBox = root.absoluteBoundingBox;
	if (!rootBox || !Array.isArray(root.children)) return null;

	for (const child of root.children) {
		if (
			child.visible === false ||
			child.type === "TEXT" ||
			child.type === "INSTANCE"
		)
			continue;
		const box = child.absoluteBoundingBox;
		if (!box || !hasVisibleSolidFill(child)) continue;
		const covers =
			Math.abs(box.x - rootBox.x) <= 1 &&
			Math.abs(box.y - rootBox.y) <= 1 &&
			Math.abs(box.width - rootBox.width) <= 1 &&
			Math.abs(box.height - rootBox.height) <= 1;
		if (covers) return child;
	}
	return null;
}

/**
 * Collect color data from all variants in a COMPONENT_SET.
 * For single COMPONENTs, returns data for just that component.
 */
export function collectAllVariantData(
	node: any,
	varNameMap: Map<string, string>,
	lookup: ComponentLookup = {},
): VariantColorData[] {
	const variants: VariantColorData[] = [];

	const nodesToWalk =
		node.type === "COMPONENT_SET" && node.children?.length > 0
			? node.children
			: [node];

	for (const variant of nodesToWalk) {
		const data: VariantColorData = {
			variantName: variant.name || "Default",
			fills: [],
			descendantFills: [],
			iconColors: [],
			strokes: [],
			textColors: [],
			effects: [],
			icons: [],
		};

		const backgroundLayer = findBackgroundLayer(variant);
		if (backgroundLayer)
			data.backgroundLayer = backgroundLayer.name || "background layer";

		walkVariantNode(
			variant,
			data,
			{ varNameMap, lookup, backgroundLayer },
			0,
			DOC_TREE_DEPTH,
			null,
		);
		variants.push(data);
	}

	return variants;
}

interface VariantWalkContext {
	varNameMap: Map<string, string>;
	lookup: ComponentLookup;
	/** Full-bleed layer standing in for a transparent root's background, if any */
	backgroundLayer: any | null;
}

/** Walk a single variant node tree to collect colors and icons */
function walkVariantNode(
	node: any,
	data: VariantColorData,
	ctx: VariantWalkContext,
	depth: number,
	maxDepth: number,
	/** Label of the icon instance we're inside of, or null when outside any icon */
	insideIcon: string | null,
	/** An ancestor is hidden, so nothing beneath it paints either */
	ancestorHidden: boolean = false,
	/** Property that shows the nearest hidden ancestor, when one does */
	ancestorShownWhen: string | null = null,
	/** Nearest nested instance ("Tab Item (Is Selected=True)") */
	owner: string | null = null,
	/** Component that nearest nested instance is made from ("Tab Item") */
	ownerComponent: string | null = null,
): void {
	if (depth > maxDepth) return;

	const isText = node.type === "TEXT";
	// Hidden layers are COLLECTED, not skipped: a hidden focus ring is real design
	// intent. They are labeled so a reader can tell it from what actually renders —
	// and, when a boolean property reveals them, with the property that does.
	const hiddenHere = node.visible === false;
	const hidden = ancestorHidden || hiddenHere;
	// A layer inside a nested instance is controlled by THAT component's property,
	// not this one's: "Avatar's notification", never a bare "notification" that
	// reads as if the documented component had it.
	const ownProp = hiddenHere ? visibilityProperty(node) : null;
	// Named by the COMPONENT, not the instance: every tab's "Is Focused" is the Tab
	// Item's property, so "Tab 1" and "Tab 2" must not split it into two facts.
	const shownWhen = ownProp
		? ownerComponent
			? `${ownerComponent}'s ${ownProp}`
			: ownProp
		: hiddenHere
			? null
			: ancestorShownWhen;

	// Icons are reported once, at the outermost instance — everything beneath it
	// (vectors, nested instances) is that icon's artwork, not a separate icon.
	if (insideIcon === null) {
		const icon = detectIconInstance(node, ctx.lookup);
		if (icon) {
			data.icons.push(hidden ? { ...icon, hidden: true } : icon);
			insideIcon = icon.layerName || icon.name;
		}
	}

	const toEntry = (paint: any, value: string): VariantColorEntry => {
		const varId = paint.boundVariables?.color?.id;
		return {
			hex: value,
			// The variant root's own name is "Size=lg, State=hover" — not a layer name.
			// A paint on a nested INSTANCE (a tab's underline) names the instance with its
			// variant, so the selected tab's stroke reads as the selected tab's.
			nodeName:
				depth === 0
					? ""
					: node.type === "INSTANCE"
						? describeInstance(node)
						: node.name || "",
			variableId: varId,
			variableName: varId ? ctx.varNameMap.get(varId) : undefined,
			...(hidden ? { hidden: true } : {}),
			...(hidden && shownWhen ? { shownWhen } : {}),
			...(owner ? { owner } : {}),
		};
	};

	// Collect fills. Only the variant root (or its full-bleed stand-in) is a
	// BACKGROUND — a descendant's fill must never be promoted to one, or a
	// transparent variant gets documented with its icon's color as the surface.
	if (node.fills && Array.isArray(node.fills)) {
		for (const fill of node.fills) {
			const value = describePaint(fill);
			if (value) {
				const entry = toEntry(fill, value);
				if (isText) {
					data.textColors.push(entry);
				} else if (insideIcon !== null) {
					data.iconColors.push({ ...entry, iconLabel: insideIcon });
				} else if (depth === 0 || node === ctx.backgroundLayer) {
					data.fills.push(entry);
				} else {
					data.descendantFills.push(entry);
				}
			}
		}
	}

	// Collect strokes
	if (node.strokes && Array.isArray(node.strokes)) {
		for (const stroke of node.strokes) {
			const value = describePaint(stroke);
			if (value) {
				const entry = toEntry(stroke, value);
				if (insideIcon !== null) {
					data.iconColors.push({ ...entry, iconLabel: insideIcon });
				} else {
					data.strokes.push(entry);
				}
			}
		}
	}

	// Effects and opacity — outside icon artwork, which has its own internals
	if (insideIcon === null || depth === 0) {
		if (Array.isArray(node.effects)) {
			for (const effect of node.effects) {
				const value = describeEffect(effect);
				if (value) data.effects.push(toEntry(effect, value));
			}
		}
		if (typeof node.opacity === "number" && node.opacity < 1) {
			data.effects.push({
				...toEntry({}, `opacity ${Math.round(node.opacity * 100)}%`),
				variableId: node.boundVariables?.opacity?.id,
				variableName: node.boundVariables?.opacity?.id
					? ctx.varNameMap.get(node.boundVariables.opacity.id)
					: undefined,
			});
		}
	}

	// Recurse into children
	if (node.children && Array.isArray(node.children)) {
		for (const child of node.children) {
			const isNestedInstance = node.type === "INSTANCE" && depth > 0;
			walkVariantNode(
				child,
				data,
				ctx,
				depth + 1,
				maxDepth,
				insideIcon,
				hidden,
				shownWhen,
				isNestedInstance ? describeInstance(node) : owner,
				isNestedInstance ? componentNameOf(node, ctx.lookup) : ownerComponent,
			);
		}
	}
}

/**
 * Collect typography data from all text nodes in a component tree.
 */
export function collectTypographyData(
	node: any,
	depth: number = 0,
	maxDepth: number = DOC_TREE_DEPTH,
	ancestorHidden: boolean = false,
	owner: string | null = null,
): TextStyleData[] {
	const results: TextStyleData[] = [];
	if (depth > maxDepth) return results;

	// A COMPONENT_SET resolves to its default (first) variant HERE ONLY. Anything
	// documenting a set must use collectTypographyAcrossVariants — variants
	// routinely differ in weight (a selected tab is SemiBold, the rest Regular).
	if (
		node.type === "COMPONENT_SET" &&
		node.children?.length > 0 &&
		depth === 0
	) {
		return collectTypographyData(node.children[0], 0, maxDepth);
	}
	const hidden = ancestorHidden || node.visible === false;

	if (node.type === "TEXT" && node.style) {
		const s = node.style;
		const weightNames: Record<number, string> = {
			100: "Thin",
			200: "ExtraLight",
			300: "Light",
			400: "Regular",
			500: "Medium",
			600: "SemiBold",
			700: "Bold",
			800: "ExtraBold",
			900: "Black",
		};
		results.push({
			nodeName: node.name || "Text",
			fontFamily: s.fontFamily || "Unknown",
			fontWeight: s.fontWeight || 400,
			fontWeightName: weightNames[s.fontWeight] || String(s.fontWeight),
			fontSize: s.fontSize || 14,
			lineHeight: s.lineHeightPx || s.fontSize || 14,
			letterSpacing: s.letterSpacing || 0,
			...(hidden ? { hidden: true } : {}),
			...(owner ? { owner } : {}),
			// REST: characterStyleOverrides maps characters → styleOverrideTable ids; any
			// non-zero entry means part of the text departs from `style`
			...(Array.isArray(node.characterStyleOverrides) &&
			node.characterStyleOverrides.some((id: number) => id !== 0)
				? { mixed: true }
				: {}),
		});
	}

	if (node.children && Array.isArray(node.children)) {
		for (const child of node.children) {
			results.push(
				...collectTypographyData(
					child,
					depth + 1,
					maxDepth,
					hidden,
					node.type === "INSTANCE" && depth > 0
						? describeInstance(node)
						: owner,
				),
			);
		}
	}

	return results;
}

/** One row of the typography table: a text element in one style, and where it applies */
export interface TypographyRow {
	style: TextStyleData;
	/** Empty when every variant uses this style; otherwise which variants do */
	scope: string;
}

// `hidden` and `mixed` belong in the signature: a label shown in one variant and
// hidden in another is NOT "the same in all variants".
const typographySignature = (ts: TextStyleData) =>
	`${ts.fontFamily}|${ts.fontWeight}|${ts.fontSize}|${ts.lineHeight}|${ts.letterSpacing}|${ts.hidden ? "hidden" : ""}|${ts.mixed ? "mixed" : ""}`;

/**
 * Typography for EVERY variant of a set. Per text element: one row when all
 * variants agree, otherwise one row per distinct style, scoped by the variant
 * property that drives it ("Is Selected=True") or, failing that, by variant name.
 */
export function collectTypographyAcrossVariants(setNode: any): TypographyRow[] {
	const variants: any[] = Array.isArray(setNode?.children)
		? setNode.children
		: [];
	// A row's identity is (element name, style) — NOT its position in the tree.
	// Positional identity ("text-8 #4") made ten nav items' badges ten separate
	// elements, each with its own scope, and printed the same fact three times.
	const rowKey = (ts: TextStyleData) =>
		`${ts.nodeName}|${typographySignature(ts)}`;
	const perVariant = variants.map((v) => {
		const keys = new Map<string, TextStyleData>();
		for (const ts of collectTypographyData(v))
			if (!keys.has(rowKey(ts))) keys.set(rowKey(ts), ts);
		return {
			name: cleanVariantName(v.name || "Unknown"),
			props: parseVariantProperties(v.name || ""),
			keys,
		};
	});

	const order: string[] = [];
	const styles = new Map<string, TextStyleData>();
	for (const pv of perVariant) {
		for (const [key, ts] of pv.keys) {
			if (!styles.has(key)) {
				styles.set(key, ts);
				order.push(key);
			}
		}
	}

	// An element name shared by rows with DIFFERENT styles (the selected tab's
	// SemiBold Label vs the others' Regular Label) is qualified by its instance.
	const stylesPerName = new Map<string, number>();
	for (const key of order) {
		const n = styles.get(key)!.nodeName;
		stylesPerName.set(n, (stylesPerName.get(n) ?? 0) + 1);
	}

	return order.map((key) => {
		const style = styles.get(key)!;
		const having = perVariant.filter((pv) => pv.keys.has(key));
		let scope = "";
		if (having.length < perVariant.length) {
			// Which variant property decides where this (element, style) appears?
			const explanation = explainByVariantProperty(
				perVariant.map((pv) => ({
					props: pv.props,
					display: pv.keys.has(key) ? "yes" : "no",
				})),
			);
			const values =
				explanation?.groups
					.filter(([, display]) => display === "yes")
					.map(([pv]) => pv) ?? [];
			scope =
				explanation && values.length > 0
					? `${explanation.property}=${values.join(" | ")}`
					: scopeLabel(
							having.map((pv) => pv.name),
							perVariant.length,
						);
		}
		// Text layers are often auto-named after their content — keep the table readable
		const base =
			style.nodeName.length > 40
				? `${style.nodeName.slice(0, 40)}…`
				: style.nodeName;
		const label =
			(stylesPerName.get(style.nodeName) ?? 0) > 1 && style.owner
				? `${base} in ${style.owner}`
				: base;
		return { style: { ...style, nodeName: label }, scope };
	});
}

/** "Primary / Default, Primary / Hover, +3 more" — enough to identify, short enough to read */
function scopeLabel(names: string[], total: number): string {
	if (names.length === total) return "";
	const shown = names.slice(0, 3).join(", ");
	return names.length > 3 ? `${shown}, +${names.length - 3} more` : shown;
}

/**
 * Build an anatomy tree representation from a Figma node structure.
 * Returns a formatted string showing the component's nested structure.
 */
export function buildAnatomyTree(
	node: any,
	depth: number = 0,
	maxDepth: number = DOC_TREE_DEPTH,
): string {
	if (depth > maxDepth) return "";

	// For COMPONENT_SET, pick the variant with the deepest children tree for the richest anatomy
	let targetNode = node;
	if (
		node.type === "COMPONENT_SET" &&
		node.children?.length > 0 &&
		depth === 0
	) {
		let bestChild = node.children[0];
		let bestDepth = countChildDepth(bestChild);
		for (let i = 1; i < node.children.length; i++) {
			const d = countChildDepth(node.children[i]);
			if (d > bestDepth) {
				bestDepth = d;
				bestChild = node.children[i];
			}
		}
		targetNode = bestChild;
	}

	const lines: string[] = [];
	buildAnatomyLines(targetNode, lines, "", true, 0, maxDepth);
	return lines.join("\n");
}

/** Count the maximum depth of a node's children tree */
function countChildDepth(node: any): number {
	if (
		!node.children ||
		!Array.isArray(node.children) ||
		node.children.length === 0
	)
		return 0;
	let max = 0;
	for (const child of node.children) {
		const d = countChildDepth(child);
		if (d > max) max = d;
	}
	return 1 + max;
}

function buildAnatomyLines(
	node: any,
	lines: string[],
	prefix: string,
	isLast: boolean,
	depth: number,
	maxDepth: number,
	/** Appended to this node's own line — " ×7" for a collapsed run of identical siblings */
	suffix: string = "",
): void {
	if (depth > maxDepth) return;

	const connector = depth === 0 ? "" : isLast ? "└── " : "├── ";
	const childPrefix = depth === 0 ? "" : isLast ? "    " : "│   ";

	// Build node label
	let label = node.name || node.type;
	const typeHint =
		node.type === "TEXT"
			? " (TEXT)"
			: node.type === "INSTANCE"
				? " (INSTANCE)"
				: node.type === "COMPONENT"
					? " (COMPONENT)"
					: node.type === "FRAME"
						? ""
						: node.type === "VECTOR"
							? " (VECTOR)"
							: node.type === "RECTANGLE"
								? " (RECTANGLE)"
								: "";

	// Add layout info for frames
	let layoutInfo = "";
	if (node.layoutMode) {
		const dir = node.layoutMode === "HORIZONTAL" ? "horizontal" : "vertical";
		layoutInfo = ` — ${dir} auto-layout`;
		if (node.itemSpacing !== undefined)
			layoutInfo += `, gap: ${node.itemSpacing}px`;
	}

	// Add sizing info
	let sizingInfo = "";
	if (node.primaryAxisSizingMode || node.counterAxisSizingMode) {
		const parts: string[] = [];
		// The PRIMARY axis is width only in a horizontal layout — in a vertical one it
		// is height. (These were hard-wired to width/height, mislabeling every
		// vertical auto-layout: a fixed-width sidebar printed as "fixed-height".)
		const vertical = node.layoutMode === "VERTICAL";
		if (node.primaryAxisSizingMode === "FIXED")
			parts.push(vertical ? "fixed-height" : "fixed-width");
		if (node.primaryAxisSizingMode === "AUTO") parts.push("hug-content");
		if (node.counterAxisSizingMode === "FIXED")
			parts.push(vertical ? "fixed-width" : "fixed-height");
		if (node.layoutGrow === 1) parts.push("fill");
		if (parts.length > 0) sizingInfo = ` [${parts.join(", ")}]`;
	}

	// Hidden layers stay in the tree, marked: the color table names them (a hidden
	// focus ring is real design intent), so the tree must not pretend they don't exist.
	const note = visibilityNote(node);
	const hiddenHint = note ? ` (${note})` : "";
	lines.push(
		`${prefix}${connector}${label}${typeHint}${suffix}${hiddenHint}${layoutInfo}${sizingInfo}`,
	);

	// Recurse into children, collapsing RUNS of siblings that would print
	// identically (ten nav items, five list rows) into one entry marked ×N. Compared
	// on the rendered text, so anything the tree shows — a different gap, one hidden
	// caret — keeps a sibling separate.
	if (node.children && Array.isArray(node.children) && depth < maxDepth) {
		const rendered = node.children.map((child: any) => {
			const own: string[] = [];
			buildAnatomyLines(child, own, "", true, depth + 1, maxDepth);
			return own.join("\n");
		});
		const runs: Array<{ child: any; count: number }> = [];
		node.children.forEach((child: any, i: number) => {
			const last = runs[runs.length - 1];
			if (last && rendered[i] === rendered[i - 1]) last.count++;
			else runs.push({ child, count: 1 });
		});
		runs.forEach((run, i) => {
			buildAnatomyLines(
				run.child,
				lines,
				prefix + childPrefix,
				i === runs.length - 1,
				depth + 1,
				maxDepth,
				run.count > 1 ? ` ×${run.count}` : "",
			);
		});
	}
}

/**
 * The variable a spacing-table property is bound to, read from where Figma
 * actually stores the binding. Radius and per-side stroke weights are bound PER
 * CORNER / PER SIDE (`topLeftRadius`, `strokeBottomWeight`, …) — there is never a
 * `cornerRadius` key in `boundVariables`, even when all four corners share one
 * token — so a lookup by the row's own key reported every radius token as
 * hardcoded.
 *
 * `name` is the display text for the Figma Variable column (undefined = unbound);
 * `signature` identifies the binding for cross-variant comparison.
 */
export function resolvePropertyBinding(
	node: any,
	key: string,
	varNameMap: Map<string, string> = new Map(),
): { name?: string; signature: string } {
	const bound = node?.boundVariables ?? {};
	// The same binding has two shapes. Plugin API: flat keys (`topLeftRadius`,
	// `strokeBottomWeight`). REST — which this tool reads — nests them:
	// `rectangleCornerRadii.RECTANGLE_TOP_LEFT_CORNER_RADIUS`,
	// `individualStrokeWeights.BORDER_BOTTOM_WEIGHT` (verified against JSON_REST_V1).
	const REST_NESTED: Record<string, [string, string]> = {
		topLeftRadius: ["rectangleCornerRadii", "RECTANGLE_TOP_LEFT_CORNER_RADIUS"],
		topRightRadius: [
			"rectangleCornerRadii",
			"RECTANGLE_TOP_RIGHT_CORNER_RADIUS",
		],
		bottomRightRadius: [
			"rectangleCornerRadii",
			"RECTANGLE_BOTTOM_RIGHT_CORNER_RADIUS",
		],
		bottomLeftRadius: [
			"rectangleCornerRadii",
			"RECTANGLE_BOTTOM_LEFT_CORNER_RADIUS",
		],
		strokeTopWeight: ["individualStrokeWeights", "BORDER_TOP_WEIGHT"],
		strokeRightWeight: ["individualStrokeWeights", "BORDER_RIGHT_WEIGHT"],
		strokeBottomWeight: ["individualStrokeWeights", "BORDER_BOTTOM_WEIGHT"],
		strokeLeftWeight: ["individualStrokeWeights", "BORDER_LEFT_WEIGHT"],
	};
	const idOf = (k: string): string | undefined => {
		let b = bound[k];
		if (b === undefined && REST_NESTED[k])
			b = bound[REST_NESTED[k][0]]?.[REST_NESTED[k][1]];
		const id = Array.isArray(b) ? b[0]?.id : b?.id;
		return typeof id === "string" ? id : undefined;
	};
	const nameOf = (id: string) => varNameMap.get(id) || id;

	let parts: Array<[string, string | undefined]> | null = null;
	if (key === "cornerRadius") {
		if (idOf("cornerRadius")) parts = null;
		else
			parts = [
				["top-left", idOf("topLeftRadius")],
				["top-right", idOf("topRightRadius")],
				["bottom-right", idOf("bottomRightRadius")],
				["bottom-left", idOf("bottomLeftRadius")],
			];
	} else if (key === "strokeWeight" && !idOf("strokeWeight")) {
		const sides = node?.individualStrokeWeights;
		const all: Array<[string, string, number]> = [
			["top", "strokeTopWeight", sides?.top ?? 1],
			["right", "strokeRightWeight", sides?.right ?? 1],
			["bottom", "strokeBottomWeight", sides?.bottom ?? 1],
			["left", "strokeLeftWeight", sides?.left ?? 1],
		];
		// Only sides that actually paint a border say anything about it
		parts = all.filter(([, , w]) => w > 0).map(([side, k]) => [side, idOf(k)]);
	}

	if (!parts) {
		const id = idOf(key);
		return id ? { name: nameOf(id), signature: id } : { signature: "" };
	}
	const ids = parts.map(([, id]) => id);
	const boundIds = ids.filter((id): id is string => !!id);
	if (boundIds.length === 0) return { signature: "" };
	const signature = parts.map(([p, id]) => `${p}:${id ?? ""}`).join(",");
	if (boundIds.length === ids.length && new Set(boundIds).size === 1) {
		return { name: nameOf(boundIds[0]), signature: boundIds[0] };
	}
	if (new Set(boundIds).size === 1) {
		const on = parts.filter(([, id]) => id).map(([p]) => p);
		return {
			name: `${nameOf(boundIds[0])} (${on.join(", ")} only)`,
			signature,
		};
	}
	return {
		name: parts
			.map(([p, id]) => `${p}: ${id ? nameOf(id) : "unbound"}`)
			.join(", "),
		signature,
	};
}

/** Collect spacing tokens with their bound variable names. */
function collectSpacingTokens(
	node: any,
	varNameMap: Map<string, string> = new Map(),
): Array<{
	property: string;
	value: number | string;
	variableName?: string;
}> {
	const tokens: Array<{
		property: string;
		value: number | string;
		variableName?: string;
	}> = [];
	const autoLayout = !!node.layoutMode && node.layoutMode !== "NONE";

	const spacingProps = [
		{ key: "paddingTop", label: "Padding top" },
		{ key: "paddingRight", label: "Padding right" },
		{ key: "paddingBottom", label: "Padding bottom" },
		{ key: "paddingLeft", label: "Padding left" },
		{ key: "itemSpacing", label: "Gap" },
		// Cross-axis gap between wrapped rows (auto-layout WRAP); bound as its own key
		{ key: "counterAxisSpacing", label: "Row gap (wrap)" },
		{ key: "cornerRadius", label: "Border radius" },
		{ key: "strokeWeight", label: "Border width" },
		{ key: "minWidth", label: "Min width" },
		{ key: "maxWidth", label: "Max width" },
		{ key: "minHeight", label: "Min height" },
		{ key: "maxHeight", label: "Max height" },
	];

	for (const { key, label } of spacingProps) {
		let value: number | string | undefined | null = node[key];
		// Same rules as the cross-variant table: a border width only where a border
		// is painted (and per-side weights win); zero padding is reported, not omitted.
		if (key === "strokeWeight")
			value = hasVisibleStroke(node) ? describeStrokeWeight(node) : undefined;
		else if ((key.startsWith("padding") || key === "itemSpacing") && autoLayout)
			value = value ?? 0;
		else if (
			key === "cornerRadius" &&
			(value === undefined || value === null) &&
			Array.isArray(node.rectangleCornerRadii)
		) {
			value = node.rectangleCornerRadii
				.map((r: number) => `${r}px`)
				.join(" / ");
		}
		if (value !== undefined && value !== null) {
			tokens.push({
				property: label,
				value,
				variableName: resolvePropertyBinding(node, key, varNameMap).name,
			});
		}
	}

	return tokens;
}

/** True when the node paints at least one stroke */
function hasVisibleStroke(node: any): boolean {
	return (
		Array.isArray(node?.strokes) &&
		node.strokes.some((st: any) => describePaint(st) !== null)
	);
}

/**
 * The border width that actually RENDERS. With per-side weights (underlines,
 * dividers, accent bars) the scalar `strokeWeight` is a leftover from before the
 * override and appears nowhere in the component — `individualStrokeWeights` wins.
 */
export function describeStrokeWeight(node: any): number | string {
	if (!hasVisibleStroke(node)) return "none";
	const sides = node.individualStrokeWeights;
	if (sides && typeof sides === "object") {
		const order: Array<[string, number]> = [
			["top", sides.top ?? 0],
			["right", sides.right ?? 0],
			["bottom", sides.bottom ?? 0],
			["left", sides.left ?? 0],
		];
		const weights = order.map(([, w]) => w);
		if (weights.every((w) => w === weights[0])) return weights[0];
		const painted = order.filter(([, w]) => w > 0);
		// "4px bottom" reads better than "0 / 0 / 4 / 0" when few sides are in play
		if (painted.length <= 2)
			return painted.map(([side, w]) => `${w}px ${side}`).join(", ");
		return `${weights.map((w) => `${w}px`).join(" / ")} (top / right / bottom / left)`;
	}
	return node.strokeWeight ?? 0;
}

/** Parse "Size=lg, State=hover" into ordered [property, value] pairs */
export function parseVariantProperties(
	rawName: string,
): Array<[string, string]> {
	const pairs: Array<[string, string]> = [];
	for (const part of (rawName || "").split(",")) {
		const eqIdx = part.indexOf("=");
		if (eqIdx <= 0) continue;
		pairs.push([part.slice(0, eqIdx).trim(), part.slice(eqIdx + 1).trim()]);
	}
	return pairs;
}

/**
 * Find ONE variant property that fully accounts for how a value differs across
 * variants: grouping by that property leaves a single value per group.
 *
 * The explanation must be non-vacuous — with one variant per group any values
 * at all would "fit" (single-property sets), so that doesn't count.
 * Shared by spacing, typography and anatomy so they explain variation alike.
 */
export function explainByVariantProperty(
	samples: Array<{ props: Array<[string, string]>; display: string }>,
): { property: string; groups: Array<[string, string]> } | null {
	if (samples.length < 2) return null;
	for (const [propName] of samples[0].props) {
		const groups = new Map<string, Set<string>>();
		let complete = true;
		for (const x of samples) {
			const propValue = x.props.find(([n]) => n === propName)?.[1];
			if (propValue === undefined) {
				complete = false;
				break;
			}
			if (!groups.has(propValue)) groups.set(propValue, new Set());
			groups.get(propValue)!.add(x.display);
		}
		if (!complete) continue;
		if (
			groups.size > 1 &&
			groups.size < samples.length &&
			[...groups.values()].every((vals) => vals.size === 1)
		) {
			return {
				property: propName,
				groups: [...groups.entries()].map(([pv, vals]) => [pv, [...vals][0]]),
			};
		}
	}
	return null;
}

/** One row of the cross-variant spacing table */
export interface VariantSpacingRow {
	property: string;
	/** True when every variant has the same value AND the same variable binding */
	uniform: boolean;
	/** Markdown for the "Figma Variable" cell */
	variableCell: string;
	/** Markdown for the "Value" cell */
	valueCell: string;
}

export interface VariantSpacingComparison {
	variantCount: number;
	rows: VariantSpacingRow[];
	/** Human-readable findings worth a maintainer's attention (binding asymmetry) */
	inconsistencies: string[];
}

const SPACING_COMPARISON_PROPS = [
	{ key: "paddingTop", label: "Padding top" },
	{ key: "paddingRight", label: "Padding right" },
	{ key: "paddingBottom", label: "Padding bottom" },
	{ key: "paddingLeft", label: "Padding left" },
	{ key: "itemSpacing", label: "Gap" },
	// Cross-axis gap between wrapped rows (auto-layout WRAP); bound as its own key
	{ key: "counterAxisSpacing", label: "Row gap (wrap)" },
	{ key: "cornerRadius", label: "Border radius" },
	{ key: "strokeWeight", label: "Border width" },
	{ key: "minWidth", label: "Min width" },
	{ key: "maxWidth", label: "Max width" },
	{ key: "minHeight", label: "Min height" },
	{ key: "maxHeight", label: "Max height" },
];

/** Cap on variant names spelled out in a single note, so 100-variant sets stay readable */
const MAX_NAMED_VARIANTS = 5;

function formatSpacingValue(value: number | string): string {
	return typeof value === "number" ? `${value}px` : value;
}

/**
 * Compare spacing across EVERY variant of a COMPONENT_SET instead of reporting
 * the first child as if it spoke for the whole set.
 *
 *   - all variants agree            → one plain row, same as a single component
 *   - they differ along one variant
 *     property (e.g. Size)          → "varies by Size: sm 4px · md 8px"
 *   - they differ with no pattern   → "varies: 0px ×8, 55px (Primary / Default)"
 *
 * Separately flags any property bound to a variable on some variants and left
 * hardcoded on others with NO variant property accounting for the split — a
 * reliable fingerprint of an accidental edit.
 *
 * The REST API omits zero-valued spacing fields, so a property missing on one
 * variant but present on another is compared as 0, not skipped.
 */
export function collectSpacingAcrossVariants(
	setNode: any,
	varNameMap: Map<string, string> = new Map(),
): VariantSpacingComparison {
	const variants: any[] = Array.isArray(setNode?.children)
		? setNode.children
		: [];
	const result: VariantSpacingComparison = {
		variantCount: variants.length,
		rows: [],
		inconsistencies: [],
	};
	if (variants.length === 0) return result;

	for (const { key, label } of SPACING_COMPARISON_PROPS) {
		const isPadding = key.startsWith("padding") || key === "itemSpacing";
		const isSet = (v: any) =>
			key === "strokeWeight"
				? // A border width only means something where a border is painted. REST
					// reports strokeWeight (default 1) on every node, stroked or not.
					hasVisibleStroke(v)
				: (v[key] !== undefined && v[key] !== null) ||
					// Per-corner rounding: REST drops the scalar and sends only the 4-tuple
					(key === "cornerRadius" && Array.isArray(v.rectangleCornerRadii)) ||
					// Auto-layout: REST omits zero-valued padding/gap, but 0 is a real,
					// reportable value — leaving it out is indistinguishable from "unknown"
					(isPadding && !!v.layoutMode && v.layoutMode !== "NONE");
		if (!variants.some(isSet)) continue;

		const samples = variants.map((v) => {
			let value: number | string = v[key] ?? 0;
			// Per-corner radii: `cornerRadius` is absent and the 4-tuple carries the values
			if (
				key === "cornerRadius" &&
				(v[key] === undefined || v[key] === null) &&
				Array.isArray(v.rectangleCornerRadii)
			) {
				value = v.rectangleCornerRadii.map((r: number) => `${r}px`).join(" / ");
			}
			if (key === "strokeWeight") value = describeStrokeWeight(v);
			const binding = resolvePropertyBinding(v, key, varNameMap);
			return {
				displayName: cleanVariantName(v.name || "Unknown"),
				props: parseVariantProperties(v.name || ""),
				value,
				variableName: binding.name,
				signature: `${value}|${binding.signature}`,
				display: "",
			};
		});

		const signatures = new Set(samples.map((x) => x.signature));
		if (signatures.size === 1) {
			const only = samples[0];
			result.rows.push({
				property: label,
				uniform: true,
				variableCell: only.variableName ? `\`${only.variableName}\`` : "—",
				valueCell: formatSpacingValue(only.value),
			});
			continue;
		}

		// Variable cell: every distinct token in play, plus a marker when some variants have none
		const variableNames = [
			...new Set(
				samples.map((x) => x.variableName).filter((n): n is string => !!n),
			),
		];
		const bound = samples.filter((x) => x.variableName);
		const unbound = samples.filter((x) => !x.variableName);
		const variableParts = variableNames.map((n) => `\`${n}\``);
		if (bound.length > 0 && unbound.length > 0) variableParts.push("unbound");
		const variableCell =
			variableParts.length > 0 ? variableParts.join(", ") : "—";

		// Two variants can share a pixel value yet bind different tokens. When the
		// binding is part of what varies, show it next to the value — otherwise
		// "sm 8px · lg 8px" reads as a contradiction.
		const bindingVaries =
			variableNames.length > 1 || (bound.length > 0 && unbound.length > 0);
		for (const x of samples) {
			x.display = bindingVaries
				? `${formatSpacingValue(x.value)} (${x.variableName ? `\`${x.variableName}\`` : "unbound"})`
				: formatSpacingValue(x.value);
		}

		// Is the variation fully explained by ONE variant property (e.g. Size)?
		const explanation = explainByVariantProperty(samples);
		const explainedBy = explanation?.property ?? null;
		const explainedGroups = explanation?.groups ?? [];

		let valueCell: string;
		if (explainedBy) {
			// Property values that land on the same result read better together:
			// "Active, Default, Hover 2px bottom · Focus 2px"
			const byResult = new Map<string, string[]>();
			for (const [pv, val] of explainedGroups) {
				if (!byResult.has(val)) byResult.set(val, []);
				byResult.get(val)!.push(pv);
			}
			valueCell = `varies by **${explainedBy}**: ${[...byResult.entries()].map(([val, pvs]) => `${pvs.join(", ")} ${val}`).join(" · ")}`;
		} else {
			// No pattern — list each distinct value, most common first, naming the rare ones
			const byValue = new Map<string, string[]>();
			for (const x of samples) {
				if (!byValue.has(x.display)) byValue.set(x.display, []);
				byValue.get(x.display)!.push(x.displayName);
			}
			const parts = [...byValue.entries()]
				.sort((a, b) => b[1].length - a[1].length)
				.map(([val, names]) =>
					names.length <= 2
						? `${val} — ${names.join(", ")}`
						: `${val} ×${names.length}`,
				);
			valueCell = `varies: ${parts.join(", ")}`;
		}

		result.rows.push({
			property: label,
			uniform: false,
			variableCell,
			valueCell,
		});

		// Only an UNEXPLAINED binding split is suspicious. When a variant property
		// accounts for it (a "Dot" shape that has no padding at all), it's a design
		// decision — the table row already shows it, and flagging it would be noise.
		if (bound.length > 0 && unbound.length > 0 && !explainedBy) {
			const named = unbound
				.slice(0, MAX_NAMED_VARIANTS)
				.map((x) => `${x.displayName} (${formatSpacingValue(x.value)})`)
				.join(", ");
			const more =
				unbound.length > MAX_NAMED_VARIANTS
					? `, +${unbound.length - MAX_NAMED_VARIANTS} more`
					: "";
			result.inconsistencies.push(
				`**${label}** is bound to ${variableNames.map((n) => `\`${n}\``).join(", ")} on ${bound.length} of ${samples.length} variants but hardcoded on ${unbound.length}: ${named}${more}.`,
			);
		}
	}

	return result;
}

// ============================================================================
// Component Set Resolution Helpers
// ============================================================================

/**
 * Resolve the node to use for visual/spacing/typography comparisons.
 * COMPONENT_SET frames have container-level styling (Figma's purple dashed stroke,
 * default cornerRadius: 5, organizational padding) that are NOT actual design specs.
 * The real design properties live on the child COMPONENT variants.
 * Returns the default variant (first child) for COMPONENT_SET, or the node itself otherwise.
 */
export function resolveVisualNode(node: any): any {
	if (node.type === "COMPONENT_SET" && node.children?.length > 0) {
		return node.children[0];
	}
	return node;
}

/** Detect if a node name is a Figma variant pattern like "Variant=Default, State=Hover, Size=lg" */
export function isVariantName(name: string): boolean {
	return /^[A-Za-z]+=.+,.+[A-Za-z]+=/.test(name);
}

/** Sanitize a component name for use as a file path */
export function sanitizeComponentName(name: string): string {
	return name
		.replace(/[^a-zA-Z0-9-_ ]/g, "")
		.replace(/\s+/g, "-")
		.trim();
}

/**
 * Resolve the parent COMPONENT_SET info for a variant COMPONENT node.
 * Returns the set's name, nodeId, and componentPropertyDefinitions.
 */
async function resolveComponentSetInfo(
	api: FigmaAPI,
	fileKey: string,
	nodeId: string,
	componentMeta: any,
	allComponentsMeta: any[] | null,
): Promise<{
	setName: string | null;
	setNodeId: string | null;
	propertyDefinitions: Record<string, any>;
}> {
	const empty = { setName: null, setNodeId: null, propertyDefinitions: {} };

	// Strategy 1: Check componentMeta for component_set_id (from /files/:key/components)
	const meta =
		componentMeta || allComponentsMeta?.find((c: any) => c.node_id === nodeId);
	const setId = meta?.component_set_id;
	const setName = meta?.component_set_name || null;

	if (!setId) {
		// Strategy 2: Use containing_frame from component metadata
		const containingFrame = meta?.containing_frame;
		if (containingFrame?.containingComponentSet && containingFrame?.nodeId) {
			const frameNodeId = containingFrame.nodeId;
			try {
				const setResponse = await api.getNodes(fileKey, [frameNodeId], {
					depth: 1,
				});
				const setNode = setResponse?.nodes?.[frameNodeId]?.document;
				if (setNode?.componentPropertyDefinitions) {
					return {
						setName: setNode.name || containingFrame.name || setName,
						setNodeId: frameNodeId,
						propertyDefinitions: setNode.componentPropertyDefinitions,
					};
				}
			} catch {
				logger.warn("Could not fetch component set via containing_frame");
			}
		}

		// Strategy 3: Search getComponentSets for a set matching this component's containing frame
		try {
			const setsResponse = await api.getComponentSets(fileKey);
			const sets = setsResponse?.meta?.component_sets;
			if (sets && Array.isArray(sets)) {
				// Match by containing_frame name or by node name prefix
				const nodeName =
					allComponentsMeta?.find((c: any) => c.node_id === nodeId)?.name || "";
				const matchingSet = containingFrame?.name
					? sets.find((s: any) => s.name === containingFrame.name)
					: null;
				if (matchingSet) {
					const setNodeId = matchingSet.node_id;
					const setNodeResponse = await api.getNodes(fileKey, [setNodeId], {
						depth: 1,
					});
					const setNode = setNodeResponse?.nodes?.[setNodeId]?.document;
					if (setNode?.componentPropertyDefinitions) {
						return {
							setName: setNode.name || matchingSet.name,
							setNodeId,
							propertyDefinitions: setNode.componentPropertyDefinitions,
						};
					}
				}
			}
		} catch {
			logger.warn("Could not resolve component set via getComponentSets");
		}

		return { ...empty, setName };
	}

	// Fetch the COMPONENT_SET node to get componentPropertyDefinitions
	try {
		const setResponse = await api.getNodes(fileKey, [setId], { depth: 1 });
		const setNode = setResponse?.nodes?.[setId]?.document;
		if (setNode) {
			return {
				setName: setNode.name || setName,
				setNodeId: setId,
				propertyDefinitions: setNode.componentPropertyDefinitions || {},
			};
		}
	} catch {
		logger.warn({ setId }, "Could not fetch component set node");
	}

	return { ...empty, setName };
}

/**
 * Extract a clean component name from a node, resolving variant patterns.
 * "Variant=Default, State=Default, Size=default" -> uses parent set name or codeSpec fallback.
 * Preserves the casing of whatever source provides the name (no assumptions about convention).
 */
function resolveComponentName(
	node: any,
	setName: string | null,
	fallbackName?: string,
): string {
	// If we have a parent set name, prefer it (authoritative from Figma)
	if (setName) return setName;

	// If the node name is a variant pattern, try to extract something useful
	if (isVariantName(node.name)) {
		// Use fallback (from codeSpec.metadata.name or file path) preserving original casing
		if (fallbackName) return fallbackName;
		// Last resort: extract first variant value as name hint
		return node.name.split(",")[0].split("=")[1]?.trim() || node.name;
	}

	return node.name || fallbackName || "Component";
}

// ============================================================================
// Parity Comparators
// ============================================================================

function compareVisual(
	node: any,
	codeSpec: CodeSpec,
	discrepancies: ParityDiscrepancy[],
): void {
	const cv = codeSpec.visual;
	if (!cv) return;

	// Background / fill color
	const figmaFill = extractFirstFillColor(node.fills);
	if (figmaFill && cv.backgroundColor) {
		const normalizedDesign = normalizeColor(figmaFill);
		const normalizedCode = normalizeColor(cv.backgroundColor);
		if (normalizedDesign !== normalizedCode) {
			discrepancies.push({
				category: "visual",
				property: "backgroundColor",
				severity: "major",
				designValue: figmaFill,
				codeValue: cv.backgroundColor,
				message: `Background color mismatch: design=${figmaFill}, code=${cv.backgroundColor}`,
				suggestion: `Update to match ${figmaFill}`,
			});
		}
	}

	// Border / stroke color
	const figmaStroke = extractFirstStrokeColor(node.strokes);
	if (figmaStroke && cv.borderColor) {
		const normalizedDesign = normalizeColor(figmaStroke);
		const normalizedCode = normalizeColor(cv.borderColor);
		if (normalizedDesign !== normalizedCode) {
			discrepancies.push({
				category: "visual",
				property: "borderColor",
				severity: "major",
				designValue: figmaStroke,
				codeValue: cv.borderColor,
				message: `Border color mismatch: design=${figmaStroke}, code=${cv.borderColor}`,
				suggestion: `Update to match ${figmaStroke}`,
			});
		}
	}

	// Border width / stroke weight
	if (node.strokeWeight !== undefined && cv.borderWidth !== undefined) {
		if (!numericClose(node.strokeWeight, cv.borderWidth)) {
			discrepancies.push({
				category: "visual",
				property: "borderWidth",
				severity: "minor",
				designValue: node.strokeWeight,
				codeValue: cv.borderWidth,
				message: `Border width mismatch: design=${node.strokeWeight}px, code=${cv.borderWidth}px`,
			});
		}
	}

	// Corner radius
	const figmaRadius = node.cornerRadius;
	if (figmaRadius !== undefined && cv.borderRadius !== undefined) {
		const codeRadius =
			typeof cv.borderRadius === "string"
				? parseFloat(cv.borderRadius)
				: cv.borderRadius;
		if (!isNaN(codeRadius) && !numericClose(figmaRadius, codeRadius)) {
			discrepancies.push({
				category: "visual",
				property: "borderRadius",
				severity: "minor",
				designValue: figmaRadius,
				codeValue: cv.borderRadius,
				message: `Border radius mismatch: design=${figmaRadius}px, code=${cv.borderRadius}`,
			});
		}
	}

	// Opacity
	if (node.opacity !== undefined && cv.opacity !== undefined) {
		if (!numericClose(node.opacity, cv.opacity, 0.01)) {
			discrepancies.push({
				category: "visual",
				property: "opacity",
				severity: "minor",
				designValue: node.opacity,
				codeValue: cv.opacity,
				message: `Opacity mismatch: design=${node.opacity}, code=${cv.opacity}`,
			});
		}
	}
}

export function compareSpacing(
	node: any,
	codeSpec: CodeSpec,
	discrepancies: ParityDiscrepancy[],
): void {
	const cs = codeSpec.spacing;
	if (!cs) return;

	const designSpacing = extractSpacingProperties(node);

	const spacingProps: Array<{ key: string; designKey: string }> = [
		{ key: "paddingTop", designKey: "paddingTop" },
		{ key: "paddingRight", designKey: "paddingRight" },
		{ key: "paddingBottom", designKey: "paddingBottom" },
		{ key: "paddingLeft", designKey: "paddingLeft" },
		{ key: "gap", designKey: "gap" },
	];

	for (const { key, designKey } of spacingProps) {
		const dVal = designSpacing[designKey as keyof typeof designSpacing];
		const cVal = cs[key as keyof typeof cs];
		if (dVal !== undefined && cVal !== undefined) {
			const cNum =
				typeof cVal === "string" ? parseFloat(cVal) : (cVal as number);
			if (!isNaN(cNum) && !numericClose(dVal as number, cNum)) {
				discrepancies.push({
					category: "spacing",
					property: key,
					severity: "major",
					designValue: dVal as number,
					codeValue: cVal as number,
					message: `Spacing mismatch on ${key}: design=${dVal}px, code=${cVal}`,
				});
			}
		}
	}

	// Width/height (only compare if both are numeric)
	if (designSpacing.width !== undefined && cs.width !== undefined) {
		const cNum = typeof cs.width === "string" ? parseFloat(cs.width) : cs.width;
		if (!isNaN(cNum) && !numericClose(designSpacing.width, cNum, 2)) {
			discrepancies.push({
				category: "spacing",
				property: "width",
				severity: "minor",
				designValue: designSpacing.width,
				codeValue: cs.width,
				message: `Width mismatch: design=${designSpacing.width}px, code=${cs.width}`,
			});
		}
	}

	if (designSpacing.height !== undefined && cs.height !== undefined) {
		const cNum =
			typeof cs.height === "string" ? parseFloat(cs.height) : cs.height;
		if (!isNaN(cNum) && !numericClose(designSpacing.height, cNum, 2)) {
			discrepancies.push({
				category: "spacing",
				property: "height",
				severity: "minor",
				designValue: designSpacing.height,
				codeValue: cs.height,
				message: `Height mismatch: design=${designSpacing.height}px, code=${cs.height}`,
			});
		}
	}

	// Min/max size constraints. The code spec accepted these but they were never
	// compared, so a component whose Figma frame had a 320px min-width passed
	// parity against code with none.
	for (const key of [
		"minWidth",
		"maxWidth",
		"minHeight",
		"maxHeight",
	] as const) {
		const dVal =
			typeof node?.[key] === "number" ? (node[key] as number) : undefined;
		const raw = cs[key] as number | string | undefined;
		const parsed = typeof raw === "string" ? parseFloat(raw) : raw;
		// Only px can be compared; a non-px length ("20rem") is reported as-is.
		const cVal =
			typeof parsed === "number" &&
			!isNaN(parsed) &&
			!(typeof raw === "string" && /[a-z%]/i.test(raw.replace(/px\s*$/i, "")))
				? parsed
				: undefined;
		const cUnparsed =
			raw !== undefined && cVal === undefined ? String(raw) : undefined;
		const css = key.replace(/[A-Z]/, (c) => `-${c.toLowerCase()}`);
		if (dVal !== undefined && cUnparsed !== undefined) {
			discrepancies.push({
				category: "spacing",
				property: key,
				severity: "info",
				designValue: dVal,
				codeValue: cUnparsed,
				message: `${css} is ${dVal}px in Figma and ${cUnparsed} in code; not compared (non-px unit)`,
			});
		} else if (dVal !== undefined && cVal !== undefined) {
			if (!numericClose(dVal, cVal, 1)) {
				discrepancies.push({
					category: "spacing",
					property: key,
					// Same weight as a padding mismatch: a wrong min/max breaks layout.
					severity: "major",
					designValue: dVal,
					codeValue: cVal,
					message: `${css} mismatch: design=${dVal}px, code=${cVal}px`,
					suggestion: `Set ${css}: ${dVal}px`,
				});
			}
		} else if (dVal !== undefined) {
			discrepancies.push({
				category: "spacing",
				property: key,
				severity: "minor",
				designValue: dVal,
				codeValue: null,
				message: `${css} is ${dVal}px in Figma but not set in code`,
				suggestion: `Add ${css}: ${dVal}px`,
			});
		} else if (cVal !== undefined || cUnparsed !== undefined) {
			discrepancies.push({
				category: "spacing",
				property: key,
				severity: "info",
				designValue: null,
				codeValue: cVal ?? cUnparsed ?? null,
				message: `${css} is ${cVal !== undefined ? `${cVal}px` : cUnparsed} in code but not set in Figma`,
			});
		}
	}
}

function compareTypography(
	node: any,
	codeSpec: CodeSpec,
	discrepancies: ParityDiscrepancy[],
): void {
	const ct = codeSpec.typography;
	if (!ct) return;

	// Find text nodes in children or check the node itself
	let textNode = node.type === "TEXT" ? node : null;
	if (!textNode && node.children) {
		textNode = node.children.find((c: any) => c.type === "TEXT");
	}
	if (!textNode) return;

	const designTypo = extractTextProperties(textNode);

	if (designTypo.fontFamily && ct.fontFamily) {
		if (designTypo.fontFamily.toLowerCase() !== ct.fontFamily.toLowerCase()) {
			discrepancies.push({
				category: "typography",
				property: "fontFamily",
				severity: "major",
				designValue: designTypo.fontFamily,
				codeValue: ct.fontFamily,
				message: `Font family mismatch: design="${designTypo.fontFamily}", code="${ct.fontFamily}"`,
			});
		}
	}

	if (designTypo.fontSize && ct.fontSize) {
		if (!numericClose(designTypo.fontSize, ct.fontSize)) {
			discrepancies.push({
				category: "typography",
				property: "fontSize",
				severity: "major",
				designValue: designTypo.fontSize,
				codeValue: ct.fontSize,
				message: `Font size mismatch: design=${designTypo.fontSize}px, code=${ct.fontSize}px`,
			});
		}
	}

	if (designTypo.fontWeight && ct.fontWeight) {
		const codeWeight =
			typeof ct.fontWeight === "string"
				? parseInt(ct.fontWeight, 10)
				: ct.fontWeight;
		if (!isNaN(codeWeight) && designTypo.fontWeight !== codeWeight) {
			discrepancies.push({
				category: "typography",
				property: "fontWeight",
				severity: "minor",
				designValue: designTypo.fontWeight,
				codeValue: ct.fontWeight,
				message: `Font weight mismatch: design=${designTypo.fontWeight}, code=${ct.fontWeight}`,
			});
		}
	}

	if (designTypo.lineHeight && ct.lineHeight) {
		const codeLH =
			typeof ct.lineHeight === "string"
				? parseFloat(ct.lineHeight)
				: ct.lineHeight;
		if (!isNaN(codeLH) && !numericClose(designTypo.lineHeight, codeLH, 1)) {
			discrepancies.push({
				category: "typography",
				property: "lineHeight",
				severity: "minor",
				designValue: designTypo.lineHeight,
				codeValue: ct.lineHeight,
				message: `Line height mismatch: design=${designTypo.lineHeight}px, code=${ct.lineHeight}`,
			});
		}
	}
}

function compareTokens(
	enrichedData: EnrichedComponent | null,
	codeSpec: CodeSpec,
	discrepancies: ParityDiscrepancy[],
): void {
	const ct = codeSpec.tokens;
	if (!ct || !enrichedData) return;

	// Check for hardcoded values in design
	if (
		enrichedData.hardcoded_values &&
		enrichedData.hardcoded_values.length > 0
	) {
		for (const hv of enrichedData.hardcoded_values) {
			discrepancies.push({
				category: "tokens",
				property: `hardcoded:${hv.property}`,
				severity: "major",
				designValue: `${hv.value} (hardcoded)`,
				codeValue: null,
				message: `Design has hardcoded ${hv.type} value "${hv.value}" on ${hv.property}. Should use token${hv.suggested_token ? `: ${hv.suggested_token}` : ""}`,
				suggestion: hv.suggested_token
					? `Use token: ${hv.suggested_token}`
					: undefined,
			});
		}
	}

	// Cross-reference design variables with code tokens.
	// enrichment entries key off variableName (NOT name); reading `.name` here left
	// every comparison undefined (and would throw on .toLowerCase()). Use variableName
	// and skip any entries that never resolved to a real token name.
	if (enrichedData.variables_used && ct.usedTokens) {
		const designTokens = (enrichedData.variables_used as any[])
			.map((v) => v.variableName)
			.filter((n): n is string => typeof n === "string" && n.length > 0);
		const designTokenNames = designTokens.map((n) => n.toLowerCase());
		const codeTokenNames = ct.usedTokens.map((t) => t.toLowerCase());

		for (const tokenName of designTokens) {
			const normalizedName = tokenName.toLowerCase();
			if (
				!codeTokenNames.some(
					(ct) => ct.includes(normalizedName) || normalizedName.includes(ct),
				)
			) {
				discrepancies.push({
					category: "tokens",
					property: `token:${tokenName}`,
					severity: "minor",
					designValue: tokenName,
					codeValue: null,
					message: `Design uses token "${tokenName}" but code doesn't reference it`,
					suggestion: `Add token reference in code`,
				});
			}
		}

		for (const codeToken of ct.usedTokens) {
			const normalizedName = codeToken.toLowerCase();
			if (
				!designTokenNames.some(
					(dt) => dt.includes(normalizedName) || normalizedName.includes(dt),
				)
			) {
				discrepancies.push({
					category: "tokens",
					property: `token:${codeToken}`,
					severity: "info",
					designValue: null,
					codeValue: codeToken,
					message: `Code uses token "${codeToken}" but design doesn't reference it`,
				});
			}
		}
	}

	// Token coverage
	if (
		enrichedData.token_coverage !== undefined &&
		enrichedData.token_coverage < 80
	) {
		discrepancies.push({
			category: "tokens",
			property: "tokenCoverage",
			severity: enrichedData.token_coverage < 50 ? "critical" : "major",
			designValue: `${enrichedData.token_coverage}%`,
			codeValue: null,
			message: `Design token coverage is ${enrichedData.token_coverage}% (target: ≥80%)`,
			suggestion: "Replace hardcoded values with design tokens",
		});
	}
}

function compareComponentAPI(
	node: any,
	codeSpec: CodeSpec,
	discrepancies: ParityDiscrepancy[],
): void {
	const ca = codeSpec.componentAPI;
	if (!ca?.props) return;

	const figmaProps = node.componentPropertyDefinitions || {};
	const figmaPropNames = Object.keys(figmaProps);

	// Map Figma property types
	const figmaPropList = figmaPropNames.map((name) => ({
		name,
		type: figmaProps[name].type, // VARIANT, TEXT, BOOLEAN, INSTANCE_SWAP
		defaultValue: figmaProps[name].defaultValue,
		values: figmaProps[name].variantOptions || [],
	}));

	// Check each code prop against Figma properties
	for (const codeProp of ca.props) {
		const matchingFigma = figmaPropList.find(
			(fp) =>
				fp.name.toLowerCase().replace(/[^a-z0-9]/g, "") ===
				codeProp.name.toLowerCase().replace(/[^a-z0-9]/g, ""),
		);

		if (!matchingFigma) {
			discrepancies.push({
				category: "componentAPI",
				property: `prop:${codeProp.name}`,
				severity: "minor",
				designValue: null,
				codeValue: codeProp.name,
				message: `Code prop "${codeProp.name}" has no matching Figma component property`,
				suggestion: `Add component property in Figma`,
			});
		} else if (matchingFigma.type === "VARIANT" && codeProp.values) {
			// Check variant values match
			const figmaValues = matchingFigma.values.map((v: string) =>
				v.toLowerCase(),
			);
			const codeValues = codeProp.values.map((v) => v.toLowerCase());
			const missingInDesign = codeValues.filter(
				(v) => !figmaValues.includes(v),
			);
			const missingInCode = figmaValues.filter(
				(v: string) => !codeValues.includes(v),
			);

			if (missingInDesign.length > 0) {
				discrepancies.push({
					category: "componentAPI",
					property: `prop:${codeProp.name}:values`,
					severity: "major",
					designValue: matchingFigma.values.join(", "),
					codeValue: codeProp.values.join(", "),
					message: `Code has variant values not in design: ${missingInDesign.join(", ")}`,
				});
			}
			if (missingInCode.length > 0) {
				discrepancies.push({
					category: "componentAPI",
					property: `prop:${codeProp.name}:values`,
					severity: "info",
					designValue: matchingFigma.values.join(", "),
					codeValue: codeProp.values.join(", "),
					message: `Design has variant values not in code: ${missingInCode.join(", ")}`,
				});
			}
		}
	}

	// Check for Figma properties not in code
	for (const figmaProp of figmaPropList) {
		const matchingCode = ca.props.find(
			(cp) =>
				cp.name.toLowerCase().replace(/[^a-z0-9]/g, "") ===
				figmaProp.name.toLowerCase().replace(/[^a-z0-9]/g, ""),
		);
		if (!matchingCode) {
			discrepancies.push({
				category: "componentAPI",
				property: `prop:${figmaProp.name}`,
				severity: "info",
				designValue: figmaProp.name,
				codeValue: null,
				message: `Figma property "${figmaProp.name}" (${figmaProp.type}) has no matching code prop`,
			});
		}
	}
}

function compareAccessibility(
	node: any,
	codeSpec: CodeSpec,
	discrepancies: ParityDiscrepancy[],
): void {
	const ca = codeSpec.accessibility;
	if (!ca) return;

	// Check description/annotations for accessibility hints
	const description = node.descriptionMarkdown || node.description || "";
	const descLower = description.toLowerCase();
	const hasAriaAnnotation =
		descLower.includes("aria") || descLower.includes("accessibility");

	// ---- 1. ARIA Role Parity ----
	if (ca.role && !hasAriaAnnotation) {
		discrepancies.push({
			category: "accessibility",
			property: "role",
			severity: "info",
			designValue: null,
			codeValue: ca.role,
			message: `Code defines role="${ca.role}" but design has no accessibility annotations`,
			suggestion: "Add accessibility annotations in Figma description",
		});
	}

	// ---- 2. Semantic Element vs Component Name ----
	if (ca.semanticElement) {
		const nodeName = (node.name || "").toLowerCase();
		const element = ca.semanticElement.toLowerCase();
		// Check if interactive component uses correct semantic element
		const interactivePattern =
			/button|link|input|checkbox|radio|switch|toggle|tab|select/i;
		if (interactivePattern.test(nodeName)) {
			const elementMatchesDesign =
				(nodeName.includes("button") &&
					(element === "button" || ca.role === "button")) ||
				(nodeName.includes("link") &&
					(element === "a" || ca.role === "link")) ||
				(nodeName.includes("input") &&
					(element === "input" || element === "textarea")) ||
				(nodeName.includes("checkbox") &&
					(element === "input" || ca.role === "checkbox")) ||
				(nodeName.includes("radio") &&
					(element === "input" || ca.role === "radio")) ||
				(nodeName.includes("switch") &&
					(ca.role === "switch" || element === "input")) ||
				(nodeName.includes("select") &&
					(element === "select" || ca.role === "listbox")) ||
				(nodeName.includes("tab") &&
					(ca.role === "tab" || element === "button"));

			if (!elementMatchesDesign) {
				discrepancies.push({
					category: "accessibility",
					property: "semanticElement",
					severity: "major",
					designValue: nodeName,
					codeValue: `<${element}>${ca.role ? ` role="${ca.role}"` : ""}`,
					message: `Design component "${node.name}" may not match code element <${element}>`,
					suggestion: `Verify that <${element}> is the correct semantic element for a component named "${node.name}". Use native HTML elements over ARIA roles where possible.`,
				});
			}
		}
	}

	// ---- 3. Contrast Ratio ----
	if (ca.contrastRatio !== undefined && ca.contrastRatio < 4.5) {
		discrepancies.push({
			category: "accessibility",
			property: "contrastRatio",
			severity: "critical",
			designValue: null,
			codeValue: ca.contrastRatio,
			message: `Contrast ratio ${ca.contrastRatio}:1 fails WCAG AA minimum (4.5:1)`,
			suggestion: "Increase contrast ratio to at least 4.5:1",
		});
	}

	// ---- 4. Focus Indicator Parity ----
	// Check if design has a focus variant but code doesn't implement focus-visible
	const variants = node.children || [];
	const hasFocusVariant = variants.some((v: any) =>
		/focus|focused/i.test(v.name || ""),
	);

	if (hasFocusVariant && ca.focusVisible === false) {
		discrepancies.push({
			category: "accessibility",
			property: "focusVisible",
			severity: "critical",
			designValue: "focus variant exists",
			codeValue: "focusVisible: false",
			message:
				"Design has a focus variant but code does not implement :focus-visible styles",
			suggestion:
				"Add :focus-visible CSS with a visible focus ring matching the design's focus variant (WCAG 2.4.7)",
		});
	} else if (!hasFocusVariant && ca.focusVisible === true) {
		discrepancies.push({
			category: "accessibility",
			property: "focusVisible",
			severity: "minor",
			designValue: "no focus variant",
			codeValue: "focusVisible: true",
			message:
				"Code implements :focus-visible but design has no focus variant to specify the visual treatment",
			suggestion:
				"Add a focus/focused variant in Figma to document the intended focus indicator design",
		});
	}

	// ---- 5. Disabled State Parity ----
	const hasDisabledVariant = variants.some((v: any) =>
		/disabled|inactive/i.test(v.name || ""),
	);

	if (hasDisabledVariant && ca.supportsDisabled === false) {
		discrepancies.push({
			category: "accessibility",
			property: "disabled",
			severity: "major",
			designValue: "disabled variant exists",
			codeValue: "supportsDisabled: false",
			message:
				"Design has a disabled variant but code does not support disabled/aria-disabled state",
			suggestion:
				"Implement disabled or aria-disabled attribute support in the component",
		});
	} else if (!hasDisabledVariant && ca.supportsDisabled === true) {
		discrepancies.push({
			category: "accessibility",
			property: "disabled",
			severity: "minor",
			designValue: "no disabled variant",
			codeValue: "supportsDisabled: true",
			message:
				"Code supports disabled state but design has no disabled variant",
			suggestion:
				"Add a disabled variant in Figma showing the visual treatment for disabled state",
		});
	}

	// ---- 6. Error State Parity ----
	const hasErrorVariant = variants.some((v: any) =>
		/error|invalid|danger/i.test(v.name || ""),
	);

	if (hasErrorVariant && ca.supportsError === false) {
		discrepancies.push({
			category: "accessibility",
			property: "errorState",
			severity: "major",
			designValue: "error variant exists",
			codeValue: "supportsError: false",
			message:
				"Design has an error variant but code does not support aria-invalid or error messaging",
			suggestion:
				"Implement aria-invalid attribute and associated error message (aria-describedby) in the component",
		});
	}

	// ---- 7. Required Field Parity ----
	if (ca.ariaRequired !== undefined) {
		const hasRequiredVariant = variants.some((v: any) =>
			/required/i.test(v.name || ""),
		);
		const hasRequiredInDescription = descLower.includes("required");

		if (ca.ariaRequired && !hasRequiredVariant && !hasRequiredInDescription) {
			discrepancies.push({
				category: "accessibility",
				property: "required",
				severity: "minor",
				designValue: "no required indicator",
				codeValue: "ariaRequired: true",
				message:
					"Code marks field as required but design has no visual required indicator",
				suggestion:
					"Add a required indicator (asterisk, label text) in the design and/or a required variant",
			});
		}
	}

	// ---- 8. Target Size Parity ----
	if (ca.renderedSize) {
		const [codeWidth, codeHeight] = ca.renderedSize;
		const designWidth = node.absoluteBoundingBox?.width || node.size?.x;
		const designHeight = node.absoluteBoundingBox?.height || node.size?.y;

		if (designWidth && designHeight) {
			// Check if code size is significantly smaller than design (>20% reduction)
			if (codeWidth < designWidth * 0.8 || codeHeight < designHeight * 0.8) {
				discrepancies.push({
					category: "accessibility",
					property: "targetSize",
					severity: "major",
					designValue: `${Math.round(designWidth)}x${Math.round(designHeight)}`,
					codeValue: `${codeWidth}x${codeHeight}`,
					message: `Code renders significantly smaller (${codeWidth}x${codeHeight}px) than design (${Math.round(designWidth)}x${Math.round(designHeight)}px)`,
					suggestion:
						"Ensure rendered component meets the design's touch target size. Check CSS min-width/min-height.",
				});
			}
			// Check WCAG 2.5.8 minimum (24x24)
			if (codeWidth < 24 || codeHeight < 24) {
				discrepancies.push({
					category: "accessibility",
					property: "targetSize",
					severity: "critical",
					designValue: `${Math.round(designWidth)}x${Math.round(designHeight)}`,
					codeValue: `${codeWidth}x${codeHeight}`,
					message: `Code renders below WCAG 2.5.8 minimum (24x24px): ${codeWidth}x${codeHeight}px`,
					suggestion: "Increase touch target size to at least 24x24px",
				});
			}
		}
	}

	// ---- 9. Keyboard Interactions ----
	if (
		ca.keyboardInteractions &&
		ca.keyboardInteractions.length > 0 &&
		!descLower.includes("keyboard")
	) {
		discrepancies.push({
			category: "accessibility",
			property: "keyboardInteractions",
			severity: "info",
			designValue: null,
			codeValue: ca.keyboardInteractions.join(", "),
			message: `Code defines keyboard interactions (${ca.keyboardInteractions.join(", ")}) but design has no keyboard documentation`,
			suggestion:
				"Document keyboard interactions in the Figma component description for developer handoff",
		});
	}
}

function compareNaming(
	node: any,
	codeSpec: CodeSpec,
	discrepancies: ParityDiscrepancy[],
): void {
	const cm = codeSpec.metadata;
	if (!cm?.name) return;

	const designName = node.name || "";
	const codeName = cm.name;

	// Check PascalCase consistency
	const isPascal = (s: string) => /^[A-Z][a-zA-Z0-9]*$/.test(s);
	const isKebab = (s: string) => /^[a-z][a-z0-9-]*$/.test(s);

	if (
		isPascal(designName) !== isPascal(codeName) &&
		isKebab(designName) !== isKebab(codeName)
	) {
		discrepancies.push({
			category: "naming",
			property: "componentName",
			severity: "info",
			designValue: designName,
			codeValue: codeName,
			message: `Naming convention differs: design="${designName}", code="${codeName}"`,
			suggestion: "Align naming conventions between design and code",
		});
	}
}

function compareMetadata(
	node: any,
	componentMeta: any,
	codeSpec: CodeSpec,
	discrepancies: ParityDiscrepancy[],
): void {
	const cm = codeSpec.metadata;
	if (!cm) return;

	const designDesc = node.description || componentMeta?.description || "";
	if (cm.description && designDesc) {
		// Only flag if descriptions are meaningfully different (not just formatting)
		const normalizeDesc = (d: string) =>
			d
				.toLowerCase()
				.replace(/[^a-z0-9 ]/g, "")
				.trim();
		if (normalizeDesc(designDesc) !== normalizeDesc(cm.description)) {
			discrepancies.push({
				category: "metadata",
				property: "description",
				severity: "info",
				designValue: designDesc.slice(0, 100),
				codeValue: cm.description.slice(0, 100),
				message: "Component descriptions differ between design and code",
			});
		}
	}

	if (cm.status && componentMeta?.description) {
		// Check if design description contains a status
		const statusKeywords = [
			"stable",
			"experimental",
			"deprecated",
			"beta",
			"alpha",
			"draft",
		];
		const designStatus = statusKeywords.find((s) =>
			componentMeta.description.toLowerCase().includes(s),
		);
		if (designStatus && designStatus !== cm.status.toLowerCase()) {
			discrepancies.push({
				category: "metadata",
				property: "status",
				severity: "minor",
				designValue: designStatus,
				codeValue: cm.status,
				message: `Status mismatch: design implies "${designStatus}", code says "${cm.status}"`,
			});
		}
	}
}

// ============================================================================
// Action Item Generator
// ============================================================================

function generateActionItems(
	discrepancies: ParityDiscrepancy[],
	nodeId: string,
	canonicalSource: "design" | "code",
	filePath?: string,
): ParityActionItem[] {
	const items: ParityActionItem[] = [];

	for (let i = 0; i < discrepancies.length; i++) {
		const d = discrepancies[i];
		// Determine which side needs the fix
		const fixSide = canonicalSource === "design" ? "code" : "design";

		const item: ParityActionItem = {
			discrepancyIndex: i,
			side: fixSide,
		};

		if (fixSide === "design") {
			// Generate Figma tool call parameters
			switch (d.category) {
				case "visual":
					if (d.property === "backgroundColor" && d.codeValue) {
						item.figmaTool = "figma_set_fills";
						item.figmaToolParams = {
							nodeId,
							fills: [{ type: "SOLID", color: String(d.codeValue) }],
						};
					} else if (d.property === "borderColor" && d.codeValue) {
						item.figmaTool = "figma_set_strokes";
						item.figmaToolParams = {
							nodeId,
							strokes: [{ type: "SOLID", color: String(d.codeValue) }],
						};
					} else if (d.property === "borderRadius" && d.codeValue) {
						item.figmaTool = "figma_execute";
						item.figmaToolParams = {
							code: `const node = await figma.getNodeByIdAsync("${nodeId}"); if (node && "cornerRadius" in node) { node.cornerRadius = ${d.codeValue}; }`,
						};
					} else if (d.property === "borderWidth" && d.codeValue) {
						item.figmaTool = "figma_execute";
						item.figmaToolParams = {
							code: `const node = await figma.getNodeByIdAsync("${nodeId}"); if (node && "strokeWeight" in node) { node.strokeWeight = ${d.codeValue}; }`,
						};
					}
					break;

				case "spacing":
					if (d.codeValue !== null && d.codeValue !== undefined) {
						const prop = d.property;
						if (
							[
								"paddingTop",
								"paddingRight",
								"paddingBottom",
								"paddingLeft",
								"gap",
							].includes(prop)
						) {
							const figmaProp = prop === "gap" ? "itemSpacing" : prop;
							item.figmaTool = "figma_execute";
							item.figmaToolParams = {
								code: `const node = await figma.getNodeByIdAsync("${nodeId}"); if (node && "${figmaProp}" in node) { node.${figmaProp} = ${d.codeValue}; }`,
							};
						} else if (prop === "width" || prop === "height") {
							item.figmaTool = "figma_resize_node";
							item.figmaToolParams = {
								nodeId,
								[prop]: Number(d.codeValue),
							};
						}
					}
					break;

				case "componentAPI":
					if (d.property.startsWith("prop:") && d.codeValue && !d.designValue) {
						item.figmaTool = "figma_add_component_property";
						item.figmaToolParams = {
							nodeId,
							propertyName: String(d.codeValue),
							type: "VARIANT",
							defaultValue: "",
						};
					}
					break;

				case "metadata":
					if (d.property === "description" && d.codeValue) {
						item.figmaTool = "figma_set_description";
						item.figmaToolParams = {
							nodeId,
							description: String(d.codeValue),
						};
					}
					break;

				default:
					// For categories without direct tool mappings, provide a description
					item.codeChange = {
						filePath,
						property: d.property,
						currentValue: d.designValue,
						targetValue: d.codeValue,
						description: d.suggestion || d.message,
					};
					break;
			}

			// If no figma tool was assigned and no codeChange, add generic guidance
			if (!item.figmaTool && !item.codeChange) {
				item.codeChange = {
					property: d.property,
					currentValue: d.designValue,
					targetValue: d.codeValue,
					description: `Update design: ${d.message}`,
				};
			}
		} else {
			// Code-side fix
			item.codeChange = {
				filePath,
				property: d.property,
				currentValue: d.codeValue,
				targetValue: d.designValue,
				description:
					d.suggestion || `Update code to match design: ${d.message}`,
			};
		}

		items.push(item);
	}

	return items;
}

// ============================================================================
// Parity Report Presentation Instruction
// ============================================================================

/**
 * Build the ai_instruction for parity check results.
 * Defines a consistent presentation structure so any AI consuming this tool
 * produces scannable, structured reports with conversational analysis.
 */
function buildParityInstruction(
	componentName: string,
	parityScore: number,
	counts: { critical: number; major: number; minor: number; info: number },
	canonicalSource: string,
	totalDiscrepancies: number,
): string {
	if (totalDiscrepancies === 0) {
		return [
			`No discrepancies found for ${componentName}. Design and code are in sync (parity score: 100/100).`,
			"",
			"Present as:",
			"",
			`## ${componentName} — Parity Report`,
			`**Score: 100/100** | 0 critical | 0 major | 0 minor | 0 info`,
			"",
			"### Action Required",
			"None — design and code are fully aligned.",
			"",
			"### Verdict",
			"Ready for sign-off. All compared properties match between design and code.",
		].join("\n");
	}

	return [
		`Found ${totalDiscrepancies} discrepancies (parity score: ${parityScore}/100) for ${componentName}. Canonical source: '${canonicalSource}'.`,
		"",
		"Present results using this consistent structure:",
		"",
		`## ${componentName} — Parity Report`,
		`**Score: ${parityScore}/100** | ${counts.critical} critical | ${counts.major} major | ${counts.minor} minor | ${counts.info} info`,
		"",
		"### Action Required",
		"List discrepancies that represent real spec gaps needing resolution before sign-off.",
		"For each, state what differs and suggest the fix direction based on the canonical source.",
		'If no actionable items exist, write: "None — design and code are aligned on all spec values."',
		"",
		"### Aligned",
		"Compact bulleted list of properties that matched between design and code (no discrepancy flagged).",
		"Include: colors/fills, border, spacing/padding, gap, typography, layout — whichever were compared and matched.",
		"This builds confidence in what's already correct.",
		"",
		"### Notes",
		"Conversational analysis of remaining items. Explain paradigm differences (e.g., Figma component properties vs React composition slots),",
		"note missing accessibility annotations, flag metadata differences, and provide editorial recommendations.",
		"This is where context and judgment live — interpret the findings, don't just list them.",
		"",
		"### Verdict",
		"One sentence: is this component ready for sign-off, does it need minor adjustments, or are there blockers?",
		"",
		"Categorization rules:",
		"- Critical/major discrepancies → always Action Required",
		"- Minor discrepancies that are real spec gaps (colors, spacing, radius, typography, tokens) → Action Required",
		"- Minor discrepancies that are paradigm differences (className prop, React-only behavioral props) → Notes",
		"- Info-level items → always Notes",
		"- Keep Action Required focused — if a developer only reads one section, this is it",
		"- The Aligned section should be scannable in under 5 seconds",
		"- Offer to apply fixes when actionable items exist",
	].join("\n");
}

// ============================================================================
// Documentation Section Generators
// ============================================================================

/**
 * Detect the atomic-design level (atom | molecule | organism | template) of a component
 * by finding its Figma page and walking the ordered page list back to the nearest
 * section-divider page (e.g. "ATOMS", "MOLECULES", "ORGANISMS"). Returns null when the
 * file doesn't use atomic-design page sections or the page can't be resolved — callers
 * then simply omit the `level` frontmatter. Best-effort and never throws.
 */
async function detectAtomicLevel(
	api: any,
	fileKey: string,
	nodeId: string,
	setNodeId: string | null,
	_componentMeta?: any,
	_allComponentsMeta?: any[] | null,
): Promise<string | null> {
	try {
		const targetId = setNodeId || nodeId;

		// Resolve the page the component lives on — independent of library-publish
		// status (published `containing_frame` metadata is empty for many files).
		// Requesting the file with `ids` returns every page in document order, but
		// prunes each page's children to only the path reaching the requested node,
		// so the single page whose subtree still contains the node is its home page.
		const pages: any[] =
			(await api.getFile(fileKey, { ids: [targetId] }))?.document?.children ||
			[];
		const contains = (n: any): boolean =>
			n?.id === targetId ||
			(Array.isArray(n?.children) && n.children.some(contains));
		const idx = pages.findIndex((p) => contains(p));
		if (idx < 0) return null;

		// Walk back to the nearest atomic-design divider page.
		const LEVELS: Array<[string, string]> = [
			["ATOM", "atom"],
			["MOLECULE", "molecule"],
			["ORGANISM", "organism"],
			["TEMPLATE", "template"],
		];
		for (let i = idx; i >= 0; i--) {
			const stripped = (pages[i]?.name || "")
				.toUpperCase()
				.replace(/[^A-Z]/g, "");
			for (const [marker, level] of LEVELS) {
				if (stripped.startsWith(marker)) return level;
			}
		}
		return null;
	} catch {
		return null;
	}
}

export function generateFrontmatter(
	componentName: string,
	description: string,
	node: any,
	componentMeta: any,
	fileUrl: string,
	codeInfo?: CodeDocInfo,
	canonicalSource?: "figma" | "code" | "reconciled",
	level?: string | null,
	/**
	 * Newest Figma version that touched this component, when design history was
	 * pulled. Emitted as its own `figmaVersion` field rather than folded into
	 * `version` — that one is the code-side semver and means something different.
	 */
	latestDesignVersion?: {
		version_id: string;
		label: string | null;
		created_at: string;
	} | null,
	/** The commit the code-side information was read at (local mode, git repos only) */
	sourceRevision?: SourceRevision | null,
	/** Directory absolute code paths are shown relative to */
	sourceRoot?: string,
): string {
	// Only state what is actually known. "stable" / "1.0.0" used to be emitted for
	// every component and read as extracted facts.
	const status: string | null = componentMeta?.description
		?.toLowerCase()
		.includes("deprecated")
		? "deprecated"
		: codeInfo?.changelog?.[0]
			? "stable"
			: null;
	const version: string | null = codeInfo?.changelog?.[0]?.version || null;
	const tags = [componentName.toLowerCase()];
	if (level) tags.push(level);
	if (node.type === "COMPONENT_SET") tags.push("variants");
	if (node.componentPropertyDefinitions) tags.push("configurable");

	const lines = [
		"---",
		`title: ${componentName}`,
		...((description.split(/\n\s*\n|\n#{1,6}\s|\n\*\*/)[0] || description)
			.replace(/\n/g, " ")
			.replace(/\s+/g, " ")
			.trim()
			.split(/(?<=[.!?])\s+/)[0]
			? [
					`description: ${
						(description.split(/\n\s*\n|\n#{1,6}\s|\n\*\*/)[0] || description)
							.replace(/\n/g, " ")
							.replace(/\s+/g, " ")
							.trim()
							.split(/(?<=[.!?])\s+/)[0]
					}`,
				]
			: []),
		...(status ? [`status: ${status}`] : []),
		...(version ? [`version: ${version}`] : []),
		`category: components`,
		...(level ? [`level: ${level}`] : []),
		`tags: [${tags.join(", ")}]`,
		`figma: ${fileUrl}`,
	];

	if (codeInfo?.filePath) {
		lines.push(`source: ${displayPath(codeInfo.filePath, sourceRoot)}`);
	}
	if (codeInfo?.packageName) {
		lines.push(`package: ${codeInfo.packageName}`);
	}
	if (canonicalSource) {
		lines.push(`canonical: ${canonicalSource}`);
	}
	if (sourceRevision) {
		// Pins the code side of this page: without it nothing says whether the
		// code it describes is still current.
		lines.push(`sourceCommit: ${sourceRevision.commit}`);
		if (sourceRevision.dirty)
			lines.push(
				"sourceDirty: true # documented files had uncommitted changes",
			);
		if (sourceRevision.webBase)
			lines.push(`sourceRepository: ${sourceRevision.webBase}`);
	}
	if (latestDesignVersion) {
		// Quote the label — it's user-authored and may contain YAML-significant
		// characters (a colon in "v2: buttons" would otherwise break parsing).
		// Unlabeled auto-saves fall back to the date rather than the raw 19-digit
		// version ID, which carries no meaning for a docs reader.
		const date = latestDesignVersion.created_at?.split("T")[0];
		const label = latestDesignVersion.label
			? `"${latestDesignVersion.label.replace(/"/g, '\\"')}"`
			: date || latestDesignVersion.version_id;
		lines.push(`figmaVersion: ${label}`);
		if (date) lines.push(`figmaVersionDate: ${date}`);
	}

	lines.push(`lastUpdated: ${new Date().toISOString().split("T")[0]}`);
	lines.push("---");
	return lines.join("\n");
}

export function generateOverviewSection(
	componentName: string,
	description: string,
	fileUrl: string,
	parsedDesc: ParsedDescription,
	codeInfo?: CodeDocInfo,
	/** Stable web URL for a code path (pinned to a commit), when one can be resolved */
	sourceUrl?: (path: string) => string | null,
	/** Directory absolute paths are shown relative to */
	sourceRoot?: string,
): string {
	const lines: string[] = [`# ${componentName}`, ""];

	// Never publish an absolute local path (it discloses the author's username and
	// directory layout) — show it relative to the repo when known, else the file name.
	const shown = (p: string) => displayPath(p, sourceRoot);
	// Build links line. A raw repo-relative path is NOT a link — it resolves to
	// nothing once the page is published anywhere else — so link only what
	// resolves to a stable URL, and show anything else as a path.
	const links: string[] = [`**[Open in Figma](${fileUrl})**`];
	if (codeInfo?.filePath) {
		const url = sourceUrl?.(codeInfo.filePath);
		links.push(
			url
				? `**[View Source](${url})**`
				: `Source: \`${shown(codeInfo.filePath)}\``,
		);
	}
	if (codeInfo?.storybookUrl) {
		links.push(`**[Storybook](${codeInfo.storybookUrl})**`);
	}
	// A stories FILE is the stories' source, not a running Storybook — say so
	const storiesFile = codeInfo?.sourceFiles?.find(
		(f) =>
			f.role.toLowerCase().includes("storybook") ||
			f.role.toLowerCase().includes("stories") ||
			f.path.includes(".stories."),
	);
	if (storiesFile) {
		const url = sourceUrl?.(storiesFile.path);
		links.push(
			url
				? `**[Stories source](${url})**`
				: `Stories source: \`${shown(storiesFile.path)}\``,
		);
	}
	lines.push(links.join(" | "));
	lines.push("");

	// Collected separately so an empty overview doesn't leave an orphaned heading
	const section: string[] = [];

	// Use parsed overview or fall back to raw description
	// No filler: libraries that deliberately keep descriptions empty would get a
	// sentence carrying no information on every page. Nothing says more than that.
	const overviewText = parsedDesc.overview || description?.split("\n")[0] || "";
	if (overviewText.trim()) {
		section.push(overviewText);
		section.push("");
	}

	// Base component attribution
	if (codeInfo?.baseComponent) {
		const baseLink = codeInfo.baseComponent.url
			? `[${codeInfo.baseComponent.name}](${codeInfo.baseComponent.url})`
			: codeInfo.baseComponent.name;
		if (codeInfo.baseComponent.description) {
			section.push(
				`Built on ${baseLink}, ${codeInfo.baseComponent.description}`,
			);
		} else {
			section.push(`Built on ${baseLink}.`);
		}
		section.push("");
	}

	// When to Use
	if (parsedDesc.whenToUse.length > 0) {
		section.push("### When to Use");
		section.push("");
		for (const item of parsedDesc.whenToUse) {
			section.push(`- ${item}`);
		}
		section.push("");
	}

	// When NOT to Use
	if (parsedDesc.whenNotToUse.length > 0) {
		section.push("### When NOT to Use");
		section.push("");
		for (const item of parsedDesc.whenNotToUse) {
			section.push(`- ${item}`);
		}
		section.push("");
	}

	if (section.length > 0) {
		lines.push("## Overview");
		lines.push("");
		lines.push(...section);
	}

	return lines.join("\n");
}

/** Icon cell text: the icon in the slot, flagged when it's only an instance-swap default */
function formatIconCell(icons: VariantColorData["icons"]): string {
	if (!icons || icons.length === 0) return "—";
	// A chip with a leading AND a trailing icon has two — show both. A nav with
	// twenty repeats of the same one shows it once, counted.
	const groups = new Map<
		string,
		{ icon: VariantColorData["icons"][number]; total: number; hidden: number }
	>();
	for (const icon of icons) {
		const key = `${icon.name}|${icon.swapProperty ?? ""}`;
		if (!groups.has(key)) groups.set(key, { icon, total: 0, hidden: 0 });
		const g = groups.get(key)!;
		g.total++;
		if (icon.hidden) g.hidden++;
	}
	const MAX_ICON_GROUPS = 5;
	const parts = [...groups.values()]
		.slice(0, MAX_ICON_GROUPS)
		.map(({ icon, total, hidden }) => {
			if (total === 1) return formatOneIcon(icon);
			// Count first, then the note: "Placeholder ×9 _(all hidden)_"
			const label = formatOneIcon({ ...icon, hidden: false });
			const note =
				hidden === 0
					? ""
					: hidden === total
						? " _(all hidden)_"
						: ` _(${hidden} hidden)_`;
			return `${label} ×${total}${note}`;
		});
	if (groups.size > MAX_ICON_GROUPS)
		parts.push(`+${groups.size - MAX_ICON_GROUPS} more`);
	return parts.join("; ");
}

function formatOneIcon(icon: VariantColorData["icons"][number]): string {
	const notes: string[] = [];
	if (icon.swapProperty)
		notes.push(`default — swappable via **${icon.swapProperty}**`);
	if (icon.hidden) notes.push("hidden in this variant");
	return notes.length > 0 ? `${icon.name} _(${notes.join("; ")})_` : icon.name;
}

export function generateStatesAndVariantsSection(
	node: any,
	variantData?: VariantColorData[],
	lookup: ComponentLookup = {},
): string {
	const props = node.componentPropertyDefinitions;
	if (!props || Object.keys(props).length === 0) return "";

	const lines = ["", "## Variants", ""];

	const variants: Array<{
		name: string;
		values: string[];
		defaultValue: string;
	}> = [];
	const booleans: Array<{
		name: string;
		defaultValue: boolean;
		controls: string[];
	}> = [];

	// Which layers each boolean property shows/hides — read from the layers' own
	// componentPropertyReferences.visible. Nested instances are not descended
	// into: their references point at THEIR component's properties, not ours.
	const layersByBoolean = new Map<string, Set<string>>();
	const collectVisibilityRefs = (n: any, isRoot: boolean) => {
		const ref = n?.componentPropertyReferences?.visible;
		if (!isRoot && typeof ref === "string") {
			if (!layersByBoolean.has(ref)) layersByBoolean.set(ref, new Set());
			layersByBoolean.get(ref)!.add(n.name);
		}
		if (!isRoot && n?.type === "INSTANCE") return;
		for (const c of n?.children ?? []) collectVisibilityRefs(c, false);
	};
	for (const root of node.type === "COMPONENT_SET"
		? (node.children ?? [])
		: [node])
		collectVisibilityRefs(root, true);
	const textProps: Array<{ name: string; defaultValue: string }> = [];
	const instanceSwaps: Array<{
		name: string;
		defaultName: string | null;
		preferredCount: number;
	}> = [];
	const slots: Array<{
		name: string;
		preferredCount: number;
		description: string | null;
	}> = [];

	for (const [rawName, def] of Object.entries(props) as Array<[string, any]>) {
		// Strip Figma internal ID suffixes like "#17100:0" from property names
		const name = stripPropertyIdSuffix(rawName);
		if (def.type === "VARIANT") {
			variants.push({
				name,
				values: def.variantOptions || [],
				defaultValue: def.defaultValue || "",
			});
		} else if (def.type === "BOOLEAN") {
			booleans.push({
				name,
				defaultValue: def.defaultValue ?? true,
				controls: [...(layersByBoolean.get(rawName) ?? [])],
			});
		} else if (def.type === "TEXT") {
			textProps.push({ name, defaultValue: def.defaultValue || "" });
		} else if (def.type === "INSTANCE_SWAP") {
			// defaultValue is the default component's node id — name it when we can
			instanceSwaps.push({
				name,
				defaultName: resolveMainComponentName(def.defaultValue, lookup) ?? null,
				preferredCount: Array.isArray(def.preferredValues)
					? def.preferredValues.length
					: 0,
			});
		} else if (def.type === "SLOT") {
			// For a compositional component the slots ARE the API
			slots.push({
				name,
				preferredCount: Array.isArray(def.preferredValues)
					? def.preferredValues.length
					: 0,
				description:
					typeof def.description === "string" && def.description.trim()
						? def.description.trim()
						: null,
			});
		}
	}

	// Variant matrix with per-variant color data
	if (variants.length > 0 && variantData && variantData.length > 0) {
		lines.push("### Variant Matrix");
		lines.push("");

		// Determine which columns to show based on available data
		const hasIcons = variantData.some((v) => v.icons.length > 0);
		// Any color at all earns the matrix — a set of transparent (outline/ghost)
		// variants still has text and icon colors worth tabulating.
		const hasColors = variantData.some(
			(v) =>
				v.fills.length > 0 ||
				v.textColors.length > 0 ||
				v.iconColors.length > 0 ||
				v.strokes.length > 0,
		);

		if (hasColors || hasIcons) {
			const headerParts = ["Variant", "Background"];
			if (hasIcons) headerParts.push("Icon");
			headerParts.push("Text/Icon Color");
			lines.push("| " + headerParts.join(" | ") + " |");

			const separatorParts = ["--------", "----------"];
			if (hasIcons) separatorParts.push("----");
			separatorParts.push("---------------");
			lines.push("|" + separatorParts.join("|") + "|");

			for (const vd of variantData) {
				const displayName = cleanVariantName(vd.variantName);

				// A hidden layer never stands in for what renders
				const painted = (list: VariantColorEntry[]) =>
					list.find((c) => !c.hidden);

				// Get primary fill (background)
				const bgFill = painted(vd.fills);
				const bgVal = bgFill
					? bgFill.variableName
						? `\`${bgFill.variableName}\` (${bgFill.hex})`
						: bgFill.hex
					: "—";

				// Get primary text/icon color
				const textColor =
					painted(vd.textColors) ||
					painted(vd.iconColors) ||
					painted(vd.strokes);
				const textVal = textColor
					? textColor.variableName
						? `\`${textColor.variableName}\` (${textColor.hex})`
						: textColor.hex
					: "—";

				const rowParts = [`**${displayName}**`, bgVal];
				if (hasIcons) {
					rowParts.push(formatIconCell(vd.icons));
				}
				rowParts.push(textVal);
				lines.push("| " + rowParts.join(" | ") + " |");
			}
			lines.push("");
		}

		// Icon-to-variant mapping table
		if (hasIcons) {
			lines.push("### Icon Mapping");
			lines.push("");
			lines.push("| Variant | Figma Icon Instance |");
			lines.push("|---------|---------------------|");
			for (const vd of variantData) {
				const displayName = cleanVariantName(vd.variantName);
				lines.push(`| ${displayName} | ${formatIconCell(vd.icons)} |`);
			}
			lines.push("");
		}
	} else if (variants.length > 0) {
		// Fallback: simple variant table without color data
		lines.push("| Variant | Values | Default |");
		lines.push("|---------|--------|---------|");
		for (const v of variants) {
			lines.push(`| ${v.name} | ${v.values.join(", ")} | ${v.defaultValue} |`);
		}
		lines.push("");
	}

	// Configurable properties table (all property types)
	// `variants` belongs in this guard: the table below renders them as its first
	// rows, so a set with only VARIANT properties used to get no table at all.
	if (
		variants.length > 0 ||
		booleans.length > 0 ||
		textProps.length > 0 ||
		instanceSwaps.length > 0 ||
		slots.length > 0
	) {
		lines.push("### Configurable Properties");
		lines.push("");
		lines.push("| Property | Type | Default | Description |");
		lines.push("|----------|------|---------|-------------|");

		for (const v of variants) {
			lines.push(
				`| **${v.name}** | \`${v.values.map((val) => `"${val}"`).join(" \\| ")}\` | \`"${v.defaultValue}"\` | Changes visual treatment |`,
			);
		}
		for (const b of booleans) {
			// Describe the property by the layer it actually controls; never invent an
			// element from the property's name ("Is Focused" → "is focused element")
			const what =
				b.controls.length > 0
					? `Shows/hides ${b.controls.map((l) => `**${l}**`).join(", ")}`
					: "Boolean toggle";
			lines.push(
				`| **${b.name}** | \`boolean\` | \`${b.defaultValue}\` | ${what} |`,
			);
		}
		for (const t of textProps) {
			lines.push(
				`| **${t.name}** | \`string\` | \`"${t.defaultValue}"\` | Sets ${t.name.toLowerCase()} content |`,
			);
		}
		for (const sw of instanceSwaps) {
			const preferred =
				sw.preferredCount > 0 ? ` (${sw.preferredCount} preferred values)` : "";
			lines.push(
				`| **${sw.name}** | \`instance swap\` | ${sw.defaultName ? `\`${sw.defaultName}\`` : "—"} | Swaps the nested ${sw.name.toLowerCase()} instance${preferred} |`,
			);
		}
		for (const slot of slots) {
			const preferred =
				slot.preferredCount > 0
					? ` (${slot.preferredCount} preferred values)`
					: "";
			lines.push(
				`| **${slot.name}** | \`slot\` | — | ${slot.description ?? `Accepts nested content for ${slot.name.toLowerCase()}`}${preferred} |`,
			);
		}
		lines.push("");
	}

	return lines.join("\n");
}

/** Collected color entry from walking a node tree */
interface CollectedColor {
	hex: string;
	property: "fill" | "stroke" | "text";
	nodeName: string;
	variableId?: string;
}

/**
 * Recursively walk a node tree and collect all unique colors from fills, strokes, and text.
 * For COMPONENT_SET nodes, walks the first child (default variant) instead of the set frame.
 */
function collectNodeColors(
	node: any,
	colors: CollectedColor[],
	depth: number = 0,
	maxDepth: number = 3,
): void {
	if (depth > maxDepth) return;

	// For COMPONENT_SET, walk into the first child (default variant) for visual data
	if (
		node.type === "COMPONENT_SET" &&
		node.children?.length > 0 &&
		depth === 0
	) {
		collectNodeColors(node.children[0], colors, 0, maxDepth);
		return;
	}

	const isText = node.type === "TEXT";

	// Fills
	if (node.fills && Array.isArray(node.fills)) {
		for (const fill of node.fills) {
			if (fill.type === "SOLID" && fill.color && fill.visible !== false) {
				const hex = figmaRGBAToHex({
					...fill.color,
					a: fill.opacity ?? fill.color.a ?? 1,
				});
				colors.push({
					hex,
					property: isText ? "text" : "fill",
					nodeName: node.name || "",
					variableId: fill.boundVariables?.color?.id,
				});
			}
		}
	}

	// Strokes
	if (node.strokes && Array.isArray(node.strokes)) {
		for (const stroke of node.strokes) {
			if (stroke.type === "SOLID" && stroke.color && stroke.visible !== false) {
				const hex = figmaRGBAToHex({
					...stroke.color,
					a: stroke.opacity ?? stroke.color.a ?? 1,
				});
				colors.push({
					hex,
					property: "stroke",
					nodeName: node.name || "",
					variableId: stroke.boundVariables?.color?.id,
				});
			}
		}
	}

	// Recurse into children
	if (node.children && Array.isArray(node.children)) {
		for (const child of node.children) {
			collectNodeColors(child, colors, depth + 1, maxDepth);
		}
	}
}

/** Deduplicate collected colors, keeping the most descriptive context for each unique hex */
function deduplicateColors(colors: CollectedColor[]): CollectedColor[] {
	const seen = new Map<string, CollectedColor>();
	for (const c of colors) {
		const key = `${c.hex}:${c.property}`;
		if (!seen.has(key)) {
			seen.set(key, c);
		}
	}
	return Array.from(seen.values());
}

export function generateVisualSpecsSection(
	node: any,
	enrichedData: EnrichedComponent | null,
	variantData?: VariantColorData[],
	varNameMap: Map<string, string> = new Map(),
	/** The full COMPONENT_SET when `node` is its default variant — enables cross-variant spacing comparison */
	setNode?: any,
): string {
	const lines = ["", "## Token Specification", ""];

	// Fill any gaps in the caller-supplied name map from enrichment data.
	// enrichment entries key off variableId/variableName (NOT id/name), and only
	// carry a useful name when it actually resolved (not the raw VariableID).
	if (enrichedData?.variables_used) {
		for (const v of enrichedData.variables_used as any[]) {
			if (
				v.variableId &&
				v.variableName &&
				v.variableName !== v.variableId &&
				!varNameMap.has(v.variableId)
			) {
				varNameMap.set(v.variableId, v.variableName);
			}
		}
	}

	// Per-variant color token table
	if (variantData && variantData.length > 0) {
		lines.push("### Color Tokens");
		lines.push("");
		lines.push("| Element | Figma Variable | Value |");
		lines.push("|---------|---------------|-------|");

		const tokenCell = (c: VariantColorEntry) => {
			const varName =
				c.variableName ||
				(c.variableId ? varNameMap.get(c.variableId) : undefined);
			return varName ? `\`${varName}\`` : "—";
		};
		// Text layers are often auto-named after their content ("Lorem ipsum dolor…")
		const short = (name: string) =>
			name.length > 40 ? `${name.slice(0, 40)}…` : name;

		type Row = {
			label: string;
			token: string;
			value: string;
			shownWhen?: string;
			plainHidden?: boolean;
		};
		const rowText = (r: Row, withVisibility: boolean) => {
			const visibility = !withVisibility
				? ""
				: r.shownWhen
					? ` _(hidden — shown when ${r.shownWhen} = true)_`
					: r.plainHidden
						? " _(hidden layer)_"
						: "";
			return `| ${r.label}${visibility} | ${r.token} | ${r.value} |`;
		};

		// Pass 1 — each variant's rows
		const perVariant = variantData.map((vd) => {
			const rows: Row[] = [];
			const seen = new Set<string>(); // multi-path icons / repeated shapes → one row
			const add = (label: string, c: VariantColorEntry) => {
				const r: Row = {
					label,
					token: tokenCell(c),
					value: c.hex,
					...(c.hidden && c.shownWhen ? { shownWhen: c.shownWhen } : {}),
					...(c.hidden && !c.shownWhen ? { plainHidden: true } : {}),
				};
				const key = rowText(r, true);
				if (seen.has(key)) return;
				seen.add(key);
				rows.push(r);
			};
			// Same-named layers with DIFFERENT colors (a selected and an unselected tab's
			// Label) are told apart by the nested instance they live in
			const qualify = (list: VariantColorEntry[]) => {
				const byName = new Map<string, Set<string>>();
				for (const e of list) {
					if (!byName.has(e.nodeName)) byName.set(e.nodeName, new Set());
					byName.get(e.nodeName)!.add(`${e.hex}|${e.variableName ?? ""}`);
				}
				return (e: VariantColorEntry) =>
					(byName.get(e.nodeName)?.size ?? 0) > 1 && e.owner
						? ` in ${e.owner}`
						: "";
			};

			// Background — the variant's own surface only. Say so when there isn't one.
			const bgLabel = vd.backgroundLayer
				? `Background (${vd.backgroundLayer})`
				: "Background";
			if (vd.fills.length === 0)
				rows.push({
					label: "Background",
					token: "—",
					value: "none (transparent)",
				});
			for (const fill of vd.fills) add(bgLabel, fill);
			// Fills on inner layers — reported under the layer's name, never as a background
			const fillQ = qualify(vd.descendantFills);
			for (const fill of vd.descendantFills)
				add(`Fill (${fill.nodeName}${fillQ(fill)})`, fill);
			for (const c of vd.iconColors)
				add(c.iconLabel ? `Icon (${c.iconLabel})` : "Icon", c);
			const textQ = qualify(vd.textColors);
			for (const text of vd.textColors)
				add(`Text (${short(text.nodeName)}${textQ(text)})`, text);
			// Strokes go through the same writer, so a visible underline and a hidden focus
			// ring sharing one color don't print as two indistinguishable rows
			const strokeQ = qualify(vd.strokes);
			for (const stroke of vd.strokes)
				add(
					stroke.nodeName
						? `Stroke (${stroke.nodeName}${strokeQ(stroke)})`
						: "Stroke",
					stroke,
				);
			// Shadows, blurs, opacity — dropping them would imply the component is flat
			for (const fx of vd.effects)
				add(fx.nodeName ? `Effect (${fx.nodeName})` : "Effect", fx);
			return { name: cleanVariantName(vd.variantName), rows };
		});

		// Pass 2 — a layer a boolean property reveals, identical in EVERY variant, is a
		// fact about the property, not about each variant: print it once, under the
		// property. If it differs between variants, it stays with each variant.
		const hoisted = new Map<string, Row[]>();
		const hoistedKeys = new Set<string>();
		if (perVariant.length > 1) {
			for (const r of perVariant[0].rows) {
				if (!r.shownWhen) continue;
				const key = rowText(r, true);
				if (
					!perVariant.every((pv) =>
						pv.rows.some((x) => rowText(x, true) === key),
					)
				)
					continue;
				hoistedKeys.add(key);
				if (!hoisted.has(r.shownWhen)) hoisted.set(r.shownWhen, []);
				hoisted.get(r.shownWhen)!.push(r);
			}
		}

		for (const pv of perVariant) {
			lines.push(`| **${pv.name}** | | |`);
			for (const r of pv.rows)
				if (!hoistedKeys.has(rowText(r, true))) lines.push(rowText(r, true));
		}
		for (const [prop, rows] of hoisted) {
			lines.push(
				`| **When ${prop} = true** _(every variant; hidden otherwise)_ | | |`,
			);
			for (const r of rows) lines.push(rowText(r, false));
		}
		lines.push("");
	} else {
		// Fallback: collect from default variant
		const allColors: CollectedColor[] = [];
		collectNodeColors(node, allColors);
		const uniqueColors = deduplicateColors(allColors);

		if (uniqueColors.length > 0) {
			lines.push("### Colors & Fills");
			lines.push("| Property | Element | Value |");
			lines.push("|----------|---------|-------|");

			const order = { fill: 0, text: 1, stroke: 2 };
			uniqueColors.sort((a, b) => order[a.property] - order[b.property]);

			for (const c of uniqueColors) {
				const label =
					c.property === "fill"
						? "Fill"
						: c.property === "text"
							? "Text"
							: "Stroke";
				const tokenName = c.variableId
					? varNameMap.get(c.variableId)
					: undefined;
				const value = tokenName ? `${c.hex} (\`${tokenName}\`)` : c.hex;
				lines.push(`| ${label} | ${c.nodeName} | ${value} |`);
			}
			lines.push("");
		}
	}

	// Spacing tokens with variable names
	const visualNode = resolveVisualNode(node);
	const comparison =
		setNode?.type === "COMPONENT_SET" && setNode.children?.length > 1
			? collectSpacingAcrossVariants(setNode, varNameMap)
			: null;
	const spacingTokens = comparison
		? []
		: collectSpacingTokens(visualNode, varNameMap);
	if (comparison && comparison.rows.length > 0) {
		lines.push("### Spacing Tokens");
		lines.push("");
		lines.push(
			`_Compared across all ${comparison.variantCount} variants — a single value means every variant agrees._`,
		);
		lines.push("");
		lines.push("| Property | Figma Variable | Value |");
		lines.push("|----------|---------------|-------|");
		for (const row of comparison.rows) {
			lines.push(
				`| ${row.property} | ${row.variableCell} | ${row.valueCell} |`,
			);
		}
		lines.push("");
		if (comparison.inconsistencies.length > 0) {
			lines.push("#### Spacing Inconsistencies");
			lines.push("");
			lines.push(
				"_A property tokenized on most variants but hardcoded on a few usually means an accidental edit._",
			);
			lines.push("");
			for (const note of comparison.inconsistencies) lines.push(`- ${note}`);
			lines.push("");
		}
	} else if (spacingTokens.length > 0) {
		lines.push("### Spacing Tokens");
		lines.push("");
		// A lone variant doesn't speak for its whole set — say which one this is
		if (
			isVariantName(visualNode.name || "") ||
			/^[^=,]+=[^=,]+$/.test(visualNode.name || "")
		) {
			lines.push(
				`_Describes the \`${cleanVariantName(visualNode.name)}\` variant only._`,
			);
			lines.push("");
		}
		lines.push("| Property | Figma Variable | Value |");
		lines.push("|----------|---------------|-------|");
		for (const token of spacingTokens) {
			const varDisplay = token.variableName ? `\`${token.variableName}\`` : "—";
			lines.push(
				`| ${token.property} | ${varDisplay} | ${formatSpacingValue(token.value)} |`,
			);
		}
		lines.push("");
	} else {
		// Fallback: simple spacing output
		const spacing = extractSpacingProperties(visualNode);
		const hasSpacing = Object.keys(spacing).length > 0;
		if (hasSpacing) {
			lines.push("### Spacing & Layout");
			if (
				spacing.paddingTop !== undefined ||
				spacing.paddingRight !== undefined
			) {
				lines.push(
					`- Padding: ${spacing.paddingTop ?? 0}px ${spacing.paddingRight ?? 0}px ${spacing.paddingBottom ?? 0}px ${spacing.paddingLeft ?? 0}px`,
				);
			}
			if (spacing.gap !== undefined) lines.push(`- Gap: ${spacing.gap}px`);
			lines.push("");
		}

		if (visualNode.cornerRadius !== undefined) {
			lines.push(`- Border Radius: ${visualNode.cornerRadius}px`);
			lines.push("");
		}
	}

	// Token coverage
	if (enrichedData?.token_coverage !== undefined) {
		lines.push("### Token Coverage");
		lines.push(`Score: ${enrichedData.token_coverage}%`);
		if (
			enrichedData.hardcoded_values &&
			enrichedData.hardcoded_values.length > 0
		) {
			lines.push(`| Hardcoded values: ${enrichedData.hardcoded_values.length}`);
		}
		lines.push("");
	}

	return lines.join("\n");
}

function generateImplementationSection(
	codeInfo?: CodeDocInfo,
	sourceRoot?: string,
): string {
	if (!codeInfo) return "";

	const lines = ["", "## Implementation", ""];

	// Source files table
	if (codeInfo.sourceFiles && codeInfo.sourceFiles.length > 0) {
		lines.push("### Source Files");
		lines.push("");
		lines.push("| File | Role | Variants |");
		lines.push("|------|------|----------|");
		for (const sf of codeInfo.sourceFiles) {
			lines.push(
				`| \`${displayPath(sf.path, sourceRoot)}\` | ${sf.role} | ${sf.variants ?? "—"} |`,
			);
		}
		lines.push("");
	}

	// Import statement
	if (codeInfo.importStatement) {
		lines.push("### Import");
		lines.push("");
		lines.push("```tsx");
		lines.push(codeInfo.importStatement);
		lines.push("```");
		lines.push("");
	}

	// CVA / variant definition
	if (codeInfo.variantDefinition) {
		lines.push("### Variant Definition");
		lines.push("");
		lines.push("```tsx");
		lines.push(codeInfo.variantDefinition);
		lines.push("```");
		lines.push("");
	}

	// Component API - main props
	if (codeInfo.props && codeInfo.props.length > 0) {
		lines.push("### Component API");
		lines.push("");
		lines.push("| Prop | Type | Default | Description |");
		lines.push("|------|------|---------|-------------|");
		for (const p of codeInfo.props) {
			lines.push(
				`| \`${p.name}\` | \`${p.type.replace(/\|/g, "\\|")}\` | ${p.defaultValue ? `\`${p.defaultValue}\`` : "—"} | ${p.description ?? "—"} |`,
			);
		}
		lines.push("");
	}

	// Sub-component APIs
	if (codeInfo.subComponents && codeInfo.subComponents.length > 0) {
		for (const sub of codeInfo.subComponents) {
			lines.push(`#### ${sub.name}`);
			lines.push("");
			if (sub.description) {
				lines.push(sub.description);
				lines.push("");
			}
			if (sub.element) {
				lines.push(
					`Renders a \`<${sub.element}>\`${sub.dataSlot ? ` with \`data-slot="${sub.dataSlot}"\`` : ""}.`,
				);
				lines.push("");
			}
			if (sub.props && sub.props.length > 0) {
				lines.push("| Prop | Type | Default | Description |");
				lines.push("|------|------|---------|-------------|");
				for (const p of sub.props) {
					lines.push(
						`| \`${p.name}\` | \`${p.type.replace(/\|/g, "\\|")}\` | ${p.defaultValue ? `\`${p.defaultValue}\`` : "—"} | ${p.description ?? "—"} |`,
					);
				}
				lines.push("");
			}
		}
	}

	// Events
	if (codeInfo.events && codeInfo.events.length > 0) {
		lines.push("### Events");
		lines.push("");
		lines.push("| Event | Payload | Description |");
		lines.push("|-------|---------|-------------|");
		for (const e of codeInfo.events) {
			lines.push(
				`| ${e.name} | ${e.payload ?? "—"} | ${e.description ?? "—"} |`,
			);
		}
		lines.push("");
	}

	// Slots
	if (codeInfo.slots && codeInfo.slots.length > 0) {
		lines.push("### Slots");
		lines.push("");
		for (const s of codeInfo.slots) {
			lines.push(`- **${s.name}**: ${s.description ?? ""}`);
		}
		lines.push("");
	}

	// Usage examples
	if (codeInfo.usageExamples && codeInfo.usageExamples.length > 0) {
		lines.push("### Usage Examples");
		lines.push("");
		for (const ex of codeInfo.usageExamples) {
			lines.push(`#### ${ex.title}`);
			lines.push("");
			lines.push(`\`\`\`${ex.language || "tsx"}`);
			lines.push(ex.code);
			lines.push("```");
			lines.push("");
		}
	}

	return lines.join("\n");
}

function generateAccessibilitySection(
	node: any,
	parsedDesc: ParsedDescription,
	codeInfo?: CodeDocInfo,
): string {
	const lines = ["", "## Accessibility", ""];

	// Use structured accessibility notes from parsed description
	if (parsedDesc.accessibilityNotes.length > 0) {
		for (const note of parsedDesc.accessibilityNotes) {
			lines.push(`- ${note}`);
		}
		lines.push("");
	} else {
		// Fallback: check raw description for accessibility content
		const description = node.descriptionMarkdown || node.description || "";
		if (
			description.toLowerCase().includes("aria") ||
			description.toLowerCase().includes("accessibility")
		) {
			// Extract accessibility-related lines from description
			const descLines = description.split("\n");
			for (const line of descLines) {
				const lower = line.toLowerCase();
				if (
					lower.includes("aria") ||
					lower.includes("accessibility") ||
					lower.includes("screen reader") ||
					lower.includes("keyboard") ||
					lower.includes("focus") ||
					lower.includes("wcag") ||
					lower.includes("contrast")
				) {
					lines.push(`- ${line.trim().replace(/^[-*•]\s*/, "")}`);
				}
			}
			if (lines.length > 2) {
				lines.push("");
			} else {
				lines.push(
					"_Accessibility mentions found in description but not in structured format. Review the component description for details._",
				);
				lines.push("");
			}
		} else {
			lines.push(
				"_No accessibility annotations found in Figma. Add annotations to the component description._",
			);
			lines.push("");
		}
	}

	return lines.join("\n");
}

function generateDesignAnnotationsSection(node: any): string {
	// Annotations come from the Desktop Bridge plugin (node.annotations)
	// They are available when the component was fetched via Desktop Bridge
	const annotations: any[] = node.annotations || [];

	if (annotations.length === 0) {
		return [
			"",
			"## Design Annotations",
			"",
			"_No design annotations found on this node. Designers can add annotations in Dev Mode to specify animation timings, easing curves, interaction behaviors, and other implementation details._",
			"_Use `figma_get_annotations` with `include_children=true` to check child nodes for annotations._",
			"",
		].join("\n");
	}

	const lines = ["", "## Design Annotations", ""];
	lines.push(
		`Found **${annotations.length}** annotation(s) on this component:`,
		"",
	);

	for (let i = 0; i < annotations.length; i++) {
		const ann = annotations[i];
		const num = i + 1;

		// Header with category if available
		const categoryLabel = ann.categoryName
			? ` (${ann.categoryName})`
			: ann.categoryId
				? ` (category: ${ann.categoryId})`
				: "";
		lines.push(`### Annotation ${num}${categoryLabel}`);
		lines.push("");

		// Label content
		if (ann.labelMarkdown) {
			// Indent markdown content and render it
			lines.push(ann.labelMarkdown);
			lines.push("");
		} else if (ann.label) {
			lines.push(ann.label);
			lines.push("");
		}

		// Pinned properties
		if (ann.properties && ann.properties.length > 0) {
			lines.push("**Pinned Properties:**");
			for (const prop of ann.properties) {
				lines.push(`- \`${prop.type}\``);
			}
			lines.push("");
		}
	}

	return lines.join("\n");
}

function generateChangelogSection(codeInfo?: CodeDocInfo): string {
	if (!codeInfo?.changelog || codeInfo.changelog.length === 0) return "";

	const lines = ["", "## Changelog", ""];
	lines.push("| Version | Date | Changes |");
	lines.push("|---------|------|---------|");
	for (const entry of codeInfo.changelog) {
		lines.push(`| ${entry.version} | ${entry.date} | ${entry.changes} |`);
	}
	lines.push("");

	return lines.join("\n");
}

// ============================================================================
// New Section Generators (Anatomy, Typography, Content Guidelines, Parity)
// ============================================================================

/** Layer-structure fingerprint: names, types and nesting — not styling */
function structureSignature(node: any, depth: number = 0): string {
	if (depth > DOC_TREE_DEPTH) return "";
	const kids = Array.isArray(node.children)
		? node.children.map((c: any) => structureSignature(c, depth + 1)).join(",")
		: "";
	return `${node.type}:${depth === 0 ? "" : node.name}${node.visible === false ? "!" : ""}[${kids}]`;
}

const CONTAINER_TYPES = new Set([
	"FRAME",
	"GROUP",
	"INSTANCE",
	"COMPONENT",
	"COMPONENT_SET",
	"SECTION",
	"BOOLEAN_OPERATION",
]);

/**
 * Count containers sitting exactly at the fetch-depth limit with no children.
 * REST cuts a tree off by returning `children: []`, which looks identical to an
 * empty frame — so at that level an empty container MAY be hiding real content.
 * `fetchedRoot` is the node the REST call requested (levels count from it).
 */
export function countPossiblyTruncated(
	fetchedRoot: any,
	fetchDepth: number = DOC_TREE_DEPTH,
): number {
	let count = 0;
	const walk = (node: any, level: number): void => {
		if (!node) return;
		const kids = Array.isArray(node.children) ? node.children : [];
		if (level >= fetchDepth) {
			if (CONTAINER_TYPES.has(node.type) && kids.length === 0) count++;
			return;
		}
		for (const child of kids) walk(child, level + 1);
	};
	walk(fetchedRoot, 0);
	return count;
}

export function generateAnatomySection(
	node: any,
	fetchDepth: number = DOC_TREE_DEPTH,
): string {
	const lines = ["", "## Component Anatomy", ""];

	// For COMPONENT_SET, list all variants first
	if (node.type === "COMPONENT_SET" && node.children?.length > 0) {
		lines.push(`**${node.children.length} variants:**`);
		for (const child of node.children) {
			lines.push(`- ${cleanVariantName(child.name || "Unknown")}`);
		}
		lines.push("");
	}

	lines.push("### Design Structure (Figma)");
	lines.push("");

	// Variants can differ STRUCTURALLY (a scrollable variant wraps its list in
	// scroller frames and adds a fade). Showing one tree would silently drop
	// everything unique to the others — so: one tree per distinct structure.
	const MAX_STRUCTURES = 6;
	const structures: Array<{
		node: any;
		names: string[];
		props: Array<Array<[string, string]>>;
	}> = [];
	if (node.type === "COMPONENT_SET" && node.children?.length > 0) {
		const bySignature = new Map<string, number>();
		for (const variant of node.children) {
			const sig = structureSignature(variant);
			if (!bySignature.has(sig)) {
				bySignature.set(sig, structures.length);
				structures.push({ node: variant, names: [], props: [] });
			}
			const entry = structures[bySignature.get(sig)!];
			entry.names.push(cleanVariantName(variant.name || "Unknown"));
			entry.props.push(parseVariantProperties(variant.name || ""));
		}
	} else {
		structures.push({ node, names: [], props: [] });
	}

	if (structures.length > 1) {
		// Which variant property decides the structure, if one does
		const explanation = explainByVariantProperty(
			structures.flatMap((st, i) =>
				st.props.map((props) => ({ props, display: String(i) })),
			),
		);
		lines.push(
			`_${node.children.length} variants share ${structures.length} distinct layer structures${explanation ? `, decided by **${explanation.property}**` : ""}._`,
		);
		lines.push("");
		structures.slice(0, MAX_STRUCTURES).forEach((st, i) => {
			const values =
				explanation?.groups
					.filter(([, display]) => display === String(i))
					.map(([pv]) => pv) ?? [];
			const heading =
				values.length > 0
					? `${explanation!.property}=${values.join(" | ")}`
					: scopeLabel(st.names, -1);
			lines.push(
				`**${heading}** (${st.names.length} variant${st.names.length === 1 ? "" : "s"})`,
			);
			lines.push("");
			lines.push("```");
			lines.push(buildAnatomyTree(st.node));
			lines.push("```");
			lines.push("");
		});
		if (structures.length > MAX_STRUCTURES) {
			lines.push(
				`_+${structures.length - MAX_STRUCTURES} more distinct structures not shown._`,
			);
			lines.push("");
		}
	} else {
		lines.push("```");
		lines.push(buildAnatomyTree(structures[0].node));
		lines.push("```");
		lines.push("");
	}

	// Say so when the fetch may have cut the tree off, rather than presenting an
	// incomplete document as a complete one.
	const truncated = countPossiblyTruncated(node, fetchDepth);
	if (truncated > 0) {
		lines.push(
			`_Note: ${truncated} layer${truncated === 1 ? "" : "s"} sit${truncated === 1 ? "s" : ""} at the depth limit of this extraction (${fetchDepth} levels) with no visible contents. Anything nested deeper is NOT reflected in this document — colors, typography and structure below that point may be incomplete._`,
		);
		lines.push("");
	}

	return lines.join("\n");
}

export function generateTypographySection(node: any): string {
	if (node.type === "COMPONENT_SET" && node.children?.length > 1) {
		const rows = collectTypographyAcrossVariants(node);
		if (rows.length === 0) return "";
		const out = ["", "## Typography", ""];
		const scoped = rows.some((r) => r.scope);
		out.push(
			`_Compared across all ${node.children.length} variants${scoped ? " — the Applies to column shows where a style is specific to some of them" : "; every variant uses the same styles"}._`,
		);
		out.push("");
		out.push(
			`| Element | Font | Weight | Size | Line Height | Letter Spacing |${scoped ? " Applies to |" : ""}`,
		);
		out.push(
			`|---------|------|--------|------|-------------|----------------|${scoped ? "------------|" : ""}`,
		);
		for (const { style: ts, scope } of rows) {
			out.push(
				`| ${ts.nodeName}${ts.hidden ? " _(hidden layer)_" : ""}${ts.mixed ? " _(mixed styles — base style shown)_" : ""} | ${ts.fontFamily} | ${ts.fontWeightName} (${ts.fontWeight}) | ${ts.fontSize}px | ${ts.lineHeight}px | ${ts.letterSpacing === 0 ? "0" : `${ts.letterSpacing}px`} |${scoped ? ` ${scope || "all variants"} |` : ""}`,
			);
		}
		out.push("");
		return out.join("\n");
	}

	const textStyles = collectTypographyData(node);
	if (textStyles.length === 0) return "";

	const lines = ["", "## Typography", ""];
	lines.push(
		"| Element | Font | Weight | Size | Line Height | Letter Spacing |",
	);
	lines.push(
		"|---------|------|--------|------|-------------|----------------|",
	);

	// Deduplicate by font properties
	const seen = new Set<string>();
	for (const ts of textStyles) {
		const key = `${ts.fontFamily}:${ts.fontWeight}:${ts.fontSize}:${ts.lineHeight}:${ts.hidden ? "h" : ""}:${ts.mixed ? "m" : ""}`;
		if (seen.has(key)) continue;
		seen.add(key);
		const sameName = textStyles.filter(
			(o) =>
				o.nodeName === ts.nodeName &&
				`${o.fontFamily}:${o.fontWeight}:${o.fontSize}:${o.lineHeight}` !==
					`${ts.fontFamily}:${ts.fontWeight}:${ts.fontSize}:${ts.lineHeight}`,
		);
		if (sameName.length > 0 && ts.owner)
			ts.nodeName = `${ts.nodeName} in ${ts.owner}`;
		lines.push(
			`| ${ts.nodeName}${ts.hidden ? " _(hidden layer)_" : ""}${ts.mixed ? " _(mixed styles — base style shown)_" : ""} | ${ts.fontFamily} | ${ts.fontWeightName} (${ts.fontWeight}) | ${ts.fontSize}px | ${ts.lineHeight}px | ${ts.letterSpacing === 0 ? "0" : `${ts.letterSpacing}px`} |`,
		);
	}
	lines.push("");

	return lines.join("\n");
}

function generateContentGuidelinesSection(
	parsedDesc: ParsedDescription,
): string {
	if (
		parsedDesc.contentGuidelines.length === 0 &&
		parsedDesc.additionalNotes.length === 0
	)
		return "";

	const lines = ["", "## Content Guidelines", ""];

	for (const section of parsedDesc.contentGuidelines) {
		lines.push(`### ${section.heading}`);
		lines.push("");
		for (const item of section.items) {
			lines.push(`- ${item}`);
		}
		lines.push("");
	}

	if (
		parsedDesc.additionalNotes.length > 0 &&
		parsedDesc.contentGuidelines.length === 0
	) {
		for (const note of parsedDesc.additionalNotes) {
			lines.push(`- ${note}`);
		}
		lines.push("");
	}

	return lines.join("\n");
}

export function generateParitySection(
	node: any,
	codeInfo: CodeDocInfo,
): string {
	// Names match ignoring case/punctuation and a leading is/has, so Figma's
	// "Is Selected" meets code's `isSelected` / `selected`.
	const normalize = (name: string) =>
		name.toLowerCase().replace(/[^a-z0-9]/g, "");
	const keysFor = (name: string) => {
		const n = normalize(name);
		const stripped = n.replace(/^(is|has)(?=[a-z0-9])/, "");
		return stripped && stripped !== n ? [n, stripped] : [n];
	};
	const BOOL = /^(true|false)$/i;

	type FigmaProp = {
		name: string;
		kind: "values" | "boolean";
		values: Map<string, string>;
	};
	const figmaProps = new Map<string, FigmaProp>();
	if (node.type === "COMPONENT_SET" && node.children) {
		for (const child of node.children) {
			for (const [propName, value] of parseVariantProperties(
				child.name || "",
			)) {
				const key = normalize(propName);
				if (!figmaProps.has(key))
					figmaProps.set(key, {
						name: propName,
						kind: "values",
						values: new Map(),
					});
				figmaProps.get(key)!.values.set(value.toLowerCase(), value);
			}
		}
	}
	// A variant property whose only values are True/False is a boolean in all but name
	for (const p of figmaProps.values()) {
		if (p.values.size > 0 && [...p.values.keys()].every((v) => BOOL.test(v)))
			p.kind = "boolean";
	}
	// BOOLEAN component properties (show/hide toggles) are booleans too
	for (const [rawName, def] of Object.entries(
		node.componentPropertyDefinitions ?? {},
	) as Array<[string, any]>) {
		if (def?.type !== "BOOLEAN") continue;
		const name = stripPropertyIdSuffix(rawName);
		if (!figmaProps.has(normalize(name)))
			figmaProps.set(normalize(name), {
				name,
				kind: "boolean",
				values: new Map(),
			});
	}

	type CodeProp = {
		name: string;
		kind: "values" | "boolean";
		values: Map<string, string>;
	};
	const codeProps: CodeProp[] = [];
	for (const prop of codeInfo.props ?? []) {
		const type = prop.type ?? "";
		const literals = type.match(/["']([^"']+)["']/g);
		const isBoolean =
			/^\s*boolean\s*(\|\s*(undefined|null)\s*)*$/i.test(type) ||
			/^\s*(true\s*\|\s*false|false\s*\|\s*true)\s*(\|\s*(undefined|null)\s*)*$/i.test(
				type,
			);
		if (isBoolean) {
			codeProps.push({ name: prop.name, kind: "boolean", values: new Map() });
		} else if (literals) {
			const values = new Map<string, string>();
			for (const m of literals) {
				const raw = m.replace(/["']/g, "");
				values.set(raw.toLowerCase(), raw);
			}
			codeProps.push({ name: prop.name, kind: "values", values });
		}
	}

	// Pair each Figma property with at most one code prop, exact name first
	const pairs: Array<{ figma?: FigmaProp; code?: CodeProp }> = [];
	const usedCode = new Set<CodeProp>();
	for (const fp of figmaProps.values()) {
		const fKeys = keysFor(fp.name);
		const match =
			codeProps.find(
				(cp) => !usedCode.has(cp) && normalize(cp.name) === fKeys[0],
			) ??
			codeProps.find(
				(cp) =>
					!usedCode.has(cp) && keysFor(cp.name).some((k) => fKeys.includes(k)),
			);
		if (match) {
			usedCode.add(match);
			pairs.push({ figma: fp, code: match });
		}
	}
	const unmatchedFigma = [...figmaProps.values()].filter(
		(fp) => !pairs.some((p) => p.figma === fp),
	);
	const unmatchedCode = codeProps.filter((cp) => !usedCode.has(cp));
	// Long-standing behavior: a "variant" prop on one side is compared even with no counterpart
	for (const fp of unmatchedFigma.filter(
		(p) => normalize(p.name) === "variant" && p.kind === "values",
	))
		pairs.push({ figma: fp });
	for (const cp of unmatchedCode.filter(
		(p) => normalize(p.name) === "variant" && p.kind === "values",
	))
		pairs.push({ code: cp });

	const rows: string[] = [];
	const labelProperty =
		pairs.length > 1 ||
		(pairs[0] &&
			normalize((pairs[0].figma ?? pairs[0].code)!.name) !== "variant");
	for (const { figma, code } of pairs) {
		const propLabel = figma?.name || code?.name || "";
		const bothBoolean = figma?.kind === "boolean" && code?.kind === "boolean";
		if (bothBoolean) {
			rows.push(
				`| ${figma!.name} ↔ \`${code!.name}\` | Yes | Yes | In sync (boolean) |`,
			);
			continue;
		}
		if (
			figma &&
			code &&
			figma.kind !== code.kind &&
			!(figma.values.size > 0 && code.values.size > 0)
		) {
			rows.push(
				`| ${figma.name} ↔ \`${code.name}\` | Yes | Yes | **Type mismatch** — Figma ${figma.kind === "boolean" ? "True/False" : "named values"}, code \`${codeInfo.props?.find((p) => p.name === code.name)?.type ?? code.kind}\` |`,
			);
			continue;
		}
		const allValues = new Set([
			...(figma?.values.keys() ?? []),
			...(code?.values.keys() ?? []),
		]);
		for (const valueKey of allValues) {
			const inFigma = figma?.values.has(valueKey) ?? false;
			const inCode = code?.values.has(valueKey) ?? false;
			const display =
				figma?.values.get(valueKey) || code?.values.get(valueKey) || valueKey;
			const status =
				inFigma && inCode
					? "In sync"
					: inFigma
						? "Figma-only — needs code variant"
						: "Code-only — needs Figma variant";
			rows.push(
				`| ${labelProperty ? `${propLabel}: ${display}` : display} | ${inFigma ? "Yes" : "**No**"} | ${inCode ? "Yes" : "**No**"} | ${status} |`,
			);
		}
	}

	const leftoverFigma = unmatchedFigma.filter(
		(p) => !pairs.some((x) => x.figma === p),
	);
	const leftoverCode = unmatchedCode.filter(
		(p) => !pairs.some((x) => x.code === p),
	);
	// Nothing on either side that could be compared: leave the section out rather
	// than print a heading with nothing under it.
	if (
		rows.length === 0 &&
		leftoverFigma.length === 0 &&
		leftoverCode.length === 0
	)
		return "";

	const lines = ["", "## Design-Code Parity", ""];
	if (rows.length > 0) {
		lines.push("### Variant Coverage", "");
		lines.push("| Variant | In Figma | In Code | Status |");
		lines.push("|---------|----------|---------|--------|");
		lines.push(...rows, "");
	} else {
		lines.push(
			"_No Figma property matched a code prop by name and type, so nothing was compared._",
			"",
		);
	}
	if (leftoverFigma.length > 0 || leftoverCode.length > 0) {
		lines.push("**Not compared** — no counterpart on the other side:", "");
		if (leftoverFigma.length > 0)
			lines.push(
				`- Figma: ${leftoverFigma.map((p) => `${p.name} (${p.kind === "boolean" ? "True/False" : [...p.values.values()].join(" | ")})`).join(", ")}`,
			);
		if (leftoverCode.length > 0)
			lines.push(
				`- Code: ${leftoverCode.map((p) => `\`${p.name}\``).join(", ")}`,
			);
		lines.push("");
	}
	return lines.join("\n");
}

// ============================================================================
// CompanyDocsMCP Helper
// ============================================================================

/** Convert generated markdown into a CompanyDocsMCP-compatible content entry */
export function toCompanyDocsEntry(
	markdown: string,
	componentName: string,
	figmaUrl: string,
	systemName?: string,
): CompanyDocsContentEntry {
	return {
		title: componentName,
		content: markdown,
		category: "components",
		tags: [componentName.toLowerCase(), "design-system", "component"],
		metadata: {
			source: "figma-console-mcp",
			figmaUrl,
			systemName,
			generatedAt: new Date().toISOString(),
		},
	};
}

// ============================================================================
// Zod Schemas
// ============================================================================

const codeSpecSchema = z
	.object({
		filePath: z
			.string()
			.optional()
			.describe("Path to the component source file"),
		visual: z
			.object({
				backgroundColor: z.string().optional(),
				borderColor: z.string().optional(),
				borderWidth: z.number().optional(),
				borderRadius: z.union([z.number(), z.string()]).optional(),
				opacity: z.number().optional(),
				fills: z
					.array(
						z.object({
							color: z.string().optional(),
							opacity: z.number().optional(),
						}),
					)
					.optional(),
				strokes: z
					.array(
						z.object({
							color: z.string().optional(),
							width: z.number().optional(),
						}),
					)
					.optional(),
				effects: z
					.array(
						z.object({
							type: z.string(),
							color: z.string().optional(),
							offset: z.object({ x: z.number(), y: z.number() }).optional(),
							blur: z.number().optional(),
						}),
					)
					.optional(),
			})
			.optional()
			.describe("Visual properties from code (colors, borders, effects)"),
		spacing: z
			.object({
				paddingTop: z.number().optional(),
				paddingRight: z.number().optional(),
				paddingBottom: z.number().optional(),
				paddingLeft: z.number().optional(),
				gap: z.number().optional(),
				width: z.union([z.number(), z.string()]).optional(),
				height: z.union([z.number(), z.string()]).optional(),
				minWidth: z
					.union([z.number(), z.string()])
					.optional()
					.describe("px number or CSS length like '320px'"),
				minHeight: z.union([z.number(), z.string()]).optional(),
				maxWidth: z.union([z.number(), z.string()]).optional(),
				maxHeight: z.union([z.number(), z.string()]).optional(),
				layoutDirection: z.enum(["horizontal", "vertical"]).optional(),
			})
			.optional()
			.describe("Spacing and layout properties from code"),
		typography: z
			.object({
				fontFamily: z.string().optional(),
				fontSize: z.number().optional(),
				fontWeight: z.union([z.number(), z.string()]).optional(),
				lineHeight: z.union([z.number(), z.string()]).optional(),
				letterSpacing: z.number().optional(),
				textAlign: z.string().optional(),
				textDecoration: z.string().optional(),
				textTransform: z.string().optional(),
			})
			.optional()
			.describe("Typography properties from code"),
		tokens: z
			.object({
				usedTokens: z.array(z.string()).optional(),
				hardcodedValues: z
					.array(
						z.object({
							property: z.string(),
							value: z.union([z.string(), z.number()]),
						}),
					)
					.optional(),
				tokenPrefix: z.string().optional(),
			})
			.optional()
			.describe("Design token usage in code"),
		componentAPI: z
			.object({
				props: z
					.array(
						z.object({
							name: z.string(),
							type: z.string(),
							required: z.boolean().optional(),
							defaultValue: z
								.union([z.string(), z.number(), z.boolean()])
								.optional(),
							description: z.string().optional(),
							values: z.array(z.string()).optional(),
						}),
					)
					.optional(),
				events: z.array(z.string()).optional(),
				slots: z.array(z.string()).optional(),
			})
			.optional()
			.describe("Component API (props, events, slots)"),
		accessibility: z
			.object({
				role: z.string().optional(),
				ariaLabel: z.string().optional(),
				ariaRequired: z.boolean().optional(),
				keyboardInteractions: z.array(z.string()).optional(),
				contrastRatio: z.number().optional(),
				focusVisible: z.boolean().optional(),
				semanticElement: z
					.string()
					.optional()
					.describe("Semantic HTML element (e.g., 'button', 'a', 'input')"),
				supportsDisabled: z
					.boolean()
					.optional()
					.describe("Whether code supports disabled/aria-disabled state"),
				supportsError: z
					.boolean()
					.optional()
					.describe("Whether code supports aria-invalid/error state"),
				// NOTE: Use array-with-length, NOT z.tuple — tuples emit JSON Schema `items: [...]`
				// (array of schemas), which Gemini's stricter Function Calling validator rejects with
				// "is not of type 'object', 'boolean'". See issue #64. A constrained array emits
				// `items: { type: 'number' }` which all major MCP clients accept.
				renderedSize: z
					.array(z.number())
					.min(2)
					.max(2)
					.optional()
					.describe("Rendered size [width, height] in px"),
			})
			.optional()
			.describe(
				"Accessibility properties from code. Tip: use figma_scan_code_accessibility with mapToCodeSpec:true to auto-generate this from component HTML.",
			),
		metadata: z
			.object({
				name: z.string().optional(),
				description: z.string().optional(),
				status: z.string().optional(),
				version: z.string().optional(),
				tags: z.array(z.string()).optional(),
			})
			.optional()
			.describe("Component metadata from code"),
	})
	.describe(
		"Structured code-side component data. Read the component source code first, then fill in the relevant sections.",
	);

const codeDocInfoSchema = z
	.object({
		props: z
			.array(
				z.object({
					name: z.string(),
					type: z.string(),
					required: z.boolean().optional(),
					defaultValue: z.string().optional(),
					description: z.string().optional(),
				}),
			)
			.optional()
			.describe("Component props"),
		events: z
			.array(
				z.object({
					name: z.string(),
					payload: z.string().optional(),
					description: z.string().optional(),
				}),
			)
			.optional()
			.describe("Events emitted by the component"),
		slots: z
			.array(
				z.object({
					name: z.string(),
					description: z.string().optional(),
				}),
			)
			.optional()
			.describe("Named slots"),
		importStatement: z
			.string()
			.optional()
			.describe("Import statement for the component"),
		usageExamples: z
			.array(
				z.object({
					title: z.string(),
					code: z.string(),
					language: z.string().optional(),
				}),
			)
			.optional()
			.describe("Usage examples"),
		changelog: z
			.array(
				z.object({
					version: z.string(),
					date: z.string(),
					changes: z.string(),
				}),
			)
			.optional()
			.describe("Changelog entries"),
		filePath: z.string().optional().describe("Component file path"),
		storybookUrl: z
			.string()
			.optional()
			.describe(
				'URL of a running Storybook (or the component\'s story) to link from the doc. Without it, a stories file in sourceFiles is linked as "Stories source", not "Storybook".',
			),
		packageName: z.string().optional().describe("Package name"),
		variantDefinition: z
			.string()
			.optional()
			.describe("CVA or variant definition code block"),
		subComponents: z
			.array(
				z.object({
					name: z.string(),
					description: z.string().optional(),
					element: z
						.string()
						.optional()
						.describe("HTML element rendered (e.g., 'div', 'span')"),
					dataSlot: z.string().optional().describe("data-slot attribute value"),
					props: z
						.array(
							z.object({
								name: z.string(),
								type: z.string(),
								required: z.boolean().optional(),
								defaultValue: z.string().optional(),
								description: z.string().optional(),
							}),
						)
						.optional(),
				}),
			)
			.optional()
			.describe(
				"Sub-components that compose this component (e.g., AlertTitle, AlertDescription)",
			),
		sourceFiles: z
			.array(
				z.object({
					path: z.string(),
					role: z.string(),
					variants: z.number().optional(),
					description: z.string().optional(),
				}),
			)
			.optional()
			.describe("All source files related to this component"),
		baseComponent: z
			.object({
				name: z.string(),
				url: z.string().optional(),
				description: z.string().optional(),
			})
			.optional()
			.describe("Base component this extends (e.g., shadcn/ui Alert)"),
	})
	.describe(
		"Code-side documentation info. Read the component source code first, then fill in relevant sections. Include variantDefinition for CVA/variant code, subComponents for composable sub-parts, sourceFiles for all related files, and baseComponent for attribution.",
	);

// ============================================================================
// Tool Registration
// ============================================================================

export function registerDesignCodeTools(
	server: McpServer,
	getFigmaAPI: () => Promise<FigmaAPI>,
	getCurrentUrl: () => string | null,
	variablesCache?: Map<string, { data: any; timestamp: number }>,
	options?: { isRemoteMode?: boolean },
	getDesktopConnector?: () => Promise<any>,
): void {
	const isRemoteMode = options?.isRemoteMode ?? false;

	// -----------------------------------------------------------------------
	// Tool: figma_check_design_parity
	// -----------------------------------------------------------------------
	server.registerTool(
		"figma_check_design_parity",
		{
			description:
				"Compare a Figma component's design specs against code-side data to find discrepancies. Returns a parity score, categorized discrepancies, and actionable fix items for both design-side (Figma tool calls) and code-side (file edits). Read the component source code first, then pass the data in codeSpec.",
			inputSchema: z.object({
				fileUrl: z
					.string()
					.url()
					.optional()
					.describe("Figma file URL. Uses current URL if omitted."),
				nodeId: z.string().describe("Component node ID (e.g., '695:313')"),
				codeSpec: codeSpecSchema,
				canonicalSource: z
					.enum(["design", "code"])
					.optional()
					.default("design")
					.describe(
						"Which source is the canonical truth. Fixes will target the other side. Default: 'design'",
					),
				enrich: z
					.boolean()
					.optional()
					.default(true)
					.describe(
						"Enable token coverage and enrichment analysis. Default: true",
					),
			}),
		},
		async ({
			fileUrl,
			nodeId,
			codeSpec,
			canonicalSource = "design",
			enrich = true,
		}) => {
			try {
				const url = fileUrl || getCurrentUrl();
				if (!url) {
					throw new Error(
						"No Figma file URL available. Pass the fileUrl parameter or ensure the Desktop Bridge plugin is open in Figma.",
					);
				}

				const fileKey = extractFileKey(url);
				if (!fileKey) {
					throw new Error(`Invalid Figma URL: ${url}`);
				}

				logger.info(
					{ fileKey, nodeId, canonicalSource, enrich },
					"Starting design-code parity check",
				);

				const api = await getFigmaAPI();

				// Fetch component node
				const nodesResponse = await api.getNodes(fileKey, [nodeId], {
					depth: 4,
				});
				const nodeData = nodesResponse?.nodes?.[nodeId];
				if (!nodeData?.document) {
					throw new Error(`Node ${nodeId} not found in file ${fileKey}`);
				}
				const node = nodeData.document;

				// Resolve the node to use for visual/spacing/typography comparisons.
				// COMPONENT_SET frames have container styling (purple annotation stroke, etc.)
				// that are NOT actual design specs — the real properties live on the variants.
				const nodeForVisual = resolveVisualNode(node);
				if (nodeForVisual !== node) {
					logger.info(
						{ defaultVariant: nodeForVisual.name, type: node.type },
						"Using default variant for visual comparison",
					);
				}

				// Fetch component metadata for descriptions
				let componentMeta: any = null;
				let allComponentsMeta: any[] | null = null;
				try {
					const componentsResponse = await api.getComponents(fileKey);
					if (componentsResponse?.meta?.components) {
						allComponentsMeta = componentsResponse.meta.components;
						componentMeta = allComponentsMeta!.find(
							(c: any) => c.node_id === nodeId,
						);
					}
				} catch {
					logger.warn("Could not fetch component metadata");
				}

				// Resolve COMPONENT_SET info (property definitions, set name)
				let setInfo = {
					setName: null as string | null,
					setNodeId: null as string | null,
					propertyDefinitions: {} as Record<string, any>,
				};
				if (node.type === "COMPONENT_SET") {
					// We already have the set — read property definitions directly
					setInfo = {
						setName: node.name,
						setNodeId: nodeId,
						propertyDefinitions: node.componentPropertyDefinitions || {},
					};
				} else if (node.type === "COMPONENT" && isVariantName(node.name)) {
					try {
						setInfo = await resolveComponentSetInfo(
							api,
							fileKey,
							nodeId,
							componentMeta,
							allComponentsMeta,
						);
						if (setInfo.setName) {
							logger.info(
								{ setName: setInfo.setName, setNodeId: setInfo.setNodeId },
								"Resolved parent component set",
							);
						}
					} catch {
						logger.warn("Could not resolve parent component set");
					}
				}

				// Build a merged node for componentAPI comparison (use set's property definitions)
				const nodeForAPI =
					Object.keys(setInfo.propertyDefinitions).length > 0
						? {
								...node,
								componentPropertyDefinitions: setInfo.propertyDefinitions,
							}
						: node;

				// Enrichment for token analysis
				let enrichedData: EnrichedComponent | null = null;
				if (enrich) {
					try {
						const enrichmentOptions: EnrichmentOptions = {
							enrich: true,
							include_usage: true,
						};
						enrichedData = await enrichmentService.enrichComponent(
							node,
							fileKey,
							enrichmentOptions,
						);
					} catch {
						logger.warn("Enrichment failed, proceeding without token data");
					}
				}

				// Cast to the structural CodeSpec interface. The Zod schema infers
				// `accessibility.renderedSize` as `number[]` (post-#64 fix uses
				// `z.array(z.number()).min(2).max(2)` for Gemini compat), but at runtime
				// the validator guarantees exactly two numbers, matching CodeSpec's
				// `[number, number]`. TypeScript can't bridge the inference gap.
				const codeSpecTyped = codeSpec as CodeSpec;

				// Run all comparators (use nodeForVisual for design properties, nodeForAPI for component API)
				const discrepancies: ParityDiscrepancy[] = [];
				compareVisual(nodeForVisual, codeSpecTyped, discrepancies);
				compareSpacing(nodeForVisual, codeSpecTyped, discrepancies);
				compareTypography(nodeForVisual, codeSpecTyped, discrepancies);
				compareTokens(enrichedData, codeSpecTyped, discrepancies);
				compareComponentAPI(nodeForAPI, codeSpecTyped, discrepancies);
				compareAccessibility(node, codeSpecTyped, discrepancies);
				compareNaming(node, codeSpecTyped, discrepancies);
				compareMetadata(node, componentMeta, codeSpecTyped, discrepancies);

				// Sort by severity
				const severityOrder: Record<DiscrepancySeverity, number> = {
					critical: 0,
					major: 1,
					minor: 2,
					info: 3,
				};
				discrepancies.sort(
					(a, b) => severityOrder[a.severity] - severityOrder[b.severity],
				);

				// Calculate scores
				const counts = { critical: 0, major: 0, minor: 0, info: 0 };
				const categoryMap: Partial<Record<ParityCategory, number>> = {};
				for (const d of discrepancies) {
					counts[d.severity]++;
					categoryMap[d.category] = (categoryMap[d.category] || 0) + 1;
				}

				const parityScore = calculateParityScore(
					counts.critical,
					counts.major,
					counts.minor,
					counts.info,
				);

				// Generate action items
				const actionItems = generateActionItems(
					discrepancies,
					nodeId,
					canonicalSource,
					codeSpec.filePath,
				);

				const resolvedName = resolveComponentName(
					node,
					setInfo.setName,
					codeSpec.metadata?.name ||
						codeSpec.filePath
							?.split("/")
							.pop()
							?.replace(/\.\w+$/, ""),
				);

				const result: ParityCheckResult = {
					summary: {
						totalDiscrepancies: discrepancies.length,
						parityScore,
						byCritical: counts.critical,
						byMajor: counts.major,
						byMinor: counts.minor,
						byInfo: counts.info,
						categories: categoryMap,
					},
					discrepancies,
					actionItems,
					ai_instruction: buildParityInstruction(
						resolvedName,
						parityScore,
						counts,
						canonicalSource,
						discrepancies.length,
					),
					designData: {
						name: node.name,
						resolvedName,
						type: node.type,
						isComponentSet: node.type === "COMPONENT_SET",
						defaultVariantName:
							node.type === "COMPONENT_SET" ? nodeForVisual.name : undefined,
						componentSetName: setInfo.setName,
						componentSetNodeId: setInfo.setNodeId,
						fills: nodeForVisual.fills,
						strokes: nodeForVisual.strokes,
						cornerRadius: nodeForVisual.cornerRadius,
						opacity: nodeForVisual.opacity,
						spacing: extractSpacingProperties(nodeForVisual),
						componentProperties: nodeForAPI.componentPropertyDefinitions
							? Object.keys(nodeForAPI.componentPropertyDefinitions)
							: [],
						tokenCoverage: enrichedData?.token_coverage,
					},
					codeData: codeSpecTyped,
				};

				return {
					content: [{ type: "text", text: JSON.stringify(result) }],
				};
			} catch (error) {
				const message = error instanceof Error ? error.message : String(error);
				logger.error({ error: message, nodeId }, "Design parity check failed");
				return {
					content: [
						{
							type: "text",
							text: JSON.stringify({
								error: message,
								ai_instruction: `Design parity check failed: ${message}. Verify the nodeId is correct and the Figma file is accessible.`,
							}),
						},
					],
					isError: true,
				};
			}
		},
	);

	// -----------------------------------------------------------------------
	// Tool: figma_generate_component_doc
	// -----------------------------------------------------------------------
	server.registerTool(
		"figma_generate_component_doc",
		{
			description:
				"Generate AI-complete component documentation from a Figma component. Produces structured markdown with anatomy, per-variant color tokens, typography, content guidelines (parsed from Figma description), design annotations (animation timings, interaction specs, accessibility notes from Dev Mode), icon mapping, spacing tokens, and design-code parity analysis. Merges Figma design data with optional code-side info (CVA definitions, sub-component APIs, source files). Output works with any docs platform. For richest output, read the component source code first and pass codeInfo. Pass history: { figma: true, git: true } to add an ongoing '## History' section: per-version design changes pulled from Figma version history and scoped to this component, plus recent git commits touching its source files.",
			inputSchema: z.object({
				fileUrl: z
					.string()
					.url()
					.optional()
					.describe("Figma file URL. Uses current URL if omitted."),
				nodeId: z.string().describe("Component node ID (e.g., '695:313')"),
				codeInfo: codeDocInfoSchema.optional(),
				sections: z
					.object({
						overview: z.boolean().optional().default(true),
						anatomy: z.boolean().optional().default(true),
						statesAndVariants: z.boolean().optional().default(true),
						visualSpecs: z.boolean().optional().default(true),
						typography: z.boolean().optional().default(true),
						contentGuidelines: z.boolean().optional().default(true),
						behavior: z.boolean().optional().default(false),
						implementation: z.boolean().optional().default(true),
						accessibility: z.boolean().optional().default(true),
						designAnnotations: z.boolean().optional().default(true),
						relatedComponents: z.boolean().optional().default(false),
						changelog: z.boolean().optional().default(true),
						parity: z.boolean().optional().default(true),
					})
					.optional()
					.describe("Toggle which sections to include"),
				outputPath: z
					.string()
					.optional()
					.describe("Suggested output file path"),
				systemName: z
					.string()
					.optional()
					.describe("Design system name for headers"),
				enrich: z
					.boolean()
					.optional()
					.default(true)
					.describe("Enable enrichment for token data"),
				includeFrontmatter: z
					.boolean()
					.optional()
					.default(true)
					.describe("Include YAML frontmatter metadata"),
				history: z
					.object({
						figma: z
							.boolean()
							.optional()
							.default(false)
							.describe(
								"Pull design history from Figma version history, scoped to this component. Costs roughly one API call per version walked.",
							),
						git: z
							.boolean()
							.optional()
							.default(false)
							.describe(
								"Pull code history via `git log` for the component's source files. Local mode only.",
							),
						versions: z
							.number()
							.int()
							.min(1)
							.max(MAX_HISTORY_VERSIONS)
							.optional()
							.default(DEFAULT_HISTORY_VERSIONS)
							.describe(
								`How many Figma versions to walk back. Default ${DEFAULT_HISTORY_VERSIONS}, max ${MAX_HISTORY_VERSIONS}.`,
							),
						includeAutosaves: z
							.boolean()
							.optional()
							.default(false)
							.describe(
								"Include unlabeled Figma auto-saves. Default false — autosaves are noisy and often unattributed.",
							),
						mode: z
							.enum(["summary", "standard", "detailed"])
							.optional()
							.default("standard")
							.describe(
								"Design-history verbosity. detailed names individual properties and variable bindings.",
							),
						gitLimit: z
							.number()
							.int()
							.min(1)
							.max(MAX_GIT_LIMIT)
							.optional()
							.default(DEFAULT_GIT_LIMIT)
							.describe(
								`How many commits to list. Default ${DEFAULT_GIT_LIMIT}, max ${MAX_GIT_LIMIT}.`,
							),
						gitPaths: z
							.array(z.string())
							.optional()
							.describe(
								"Explicit paths to log commits for. Defaults to codeInfo.filePath plus codeInfo.sourceFiles[].path.",
							),
						repoPath: z
							.string()
							.optional()
							.describe(
								"Repo directory to run git in. Defaults to the server's working directory.",
							),
					})
					.optional()
					.describe(
						"Pull an ongoing changelog from Figma version history and/or git. When enabled, replaces the manual '## Changelog' section with a richer '## History' section. Both sources are off by default so existing callers are unaffected.",
					),
			}),
		},
		async ({
			fileUrl,
			nodeId,
			codeInfo,
			sections,
			outputPath,
			systemName,
			enrich = true,
			includeFrontmatter = true,
			history,
		}) => {
			try {
				const url = fileUrl || getCurrentUrl();
				if (!url) {
					throw new Error(
						"No Figma file URL available. Pass the fileUrl parameter or ensure the Desktop Bridge plugin is open in Figma.",
					);
				}

				const fileKey = extractFileKey(url);
				if (!fileKey) {
					throw new Error(`Invalid Figma URL: ${url}`);
				}

				logger.info(
					{ fileKey, nodeId, enrich },
					"Generating component documentation",
				);

				const api = await getFigmaAPI();

				// Fetch component node with deeper depth for anatomy & per-variant data
				// DOC_TREE_DEPTH, not 4: levels count from the requested node, so on a
				// COMPONENT_SET depth 4 left each variant only 3 — enough to silently drop
				// nested labels and a whole scroll mechanism from the generated document.
				let fetchDepth = DOC_TREE_DEPTH;
				let nodesResponse: any;
				try {
					nodesResponse = await withTimeout(
						api.getNodes(fileKey, [nodeId], { depth: DOC_TREE_DEPTH }),
						DEEP_FETCH_TIMEOUT_MS,
						"deep component fetch",
					);
				} catch (deepErr) {
					// A huge set (hundreds of variants × nested instances) can make the deep
					// fetch too slow or too large. A shallower document that SAYS it is
					// shallow beats no document — the truncation note below reports it.
					fetchDepth = SHALLOW_FETCH_DEPTH;
					logger.warn(
						{
							err: deepErr instanceof Error ? deepErr.message : String(deepErr),
						},
						"Deep fetch failed; retrying component doc fetch at reduced depth",
					);
					nodesResponse = await api.getNodes(fileKey, [nodeId], {
						depth: SHALLOW_FETCH_DEPTH,
					});
				}
				const nodeData = nodesResponse?.nodes?.[nodeId];
				if (!nodeData?.document) {
					throw new Error(`Node ${nodeId} not found in file ${fileKey}`);
				}
				const node = nodeData.document;

				// Resolve visual node (default variant for COMPONENT_SET, node itself otherwise)
				const nodeForVisual = resolveVisualNode(node);
				if (nodeForVisual !== node) {
					logger.info(
						{ defaultVariant: nodeForVisual.name, type: node.type },
						"Using default variant for visual specs in docs",
					);
				}

				// Fetch component metadata
				let componentMeta: any = null;
				let allComponentsMeta: any[] | null = null;
				try {
					const componentsResponse = await api.getComponents(fileKey);
					if (componentsResponse?.meta?.components) {
						allComponentsMeta = componentsResponse.meta.components;
						componentMeta = allComponentsMeta!.find(
							(c: any) => c.node_id === nodeId,
						);
					}
				} catch {
					logger.warn("Could not fetch component metadata");
				}

				// Resolve COMPONENT_SET info (property definitions, set name)
				let setInfo = {
					setName: null as string | null,
					setNodeId: null as string | null,
					propertyDefinitions: {} as Record<string, any>,
				};
				if (node.type === "COMPONENT_SET") {
					setInfo = {
						setName: node.name,
						setNodeId: nodeId,
						propertyDefinitions: node.componentPropertyDefinitions || {},
					};
				} else if (node.type === "COMPONENT" && isVariantName(node.name)) {
					try {
						setInfo = await resolveComponentSetInfo(
							api,
							fileKey,
							nodeId,
							componentMeta,
							allComponentsMeta,
						);
						if (setInfo.setName) {
							logger.info(
								{ setName: setInfo.setName, setNodeId: setInfo.setNodeId },
								"Resolved parent component set for docs",
							);
						}
					} catch {
						logger.warn("Could not resolve parent component set");
					}
				}

				// Use set's property definitions for variants section if available
				const nodeForVariants =
					Object.keys(setInfo.propertyDefinitions).length > 0
						? {
								...node,
								componentPropertyDefinitions: setInfo.propertyDefinitions,
							}
						: node;

				// Enrichment
				let enrichedData: EnrichedComponent | null = null;
				if (enrich) {
					try {
						const enrichmentOptions: EnrichmentOptions = {
							enrich: true,
							include_usage: true,
						};
						enrichedData = await enrichmentService.enrichComponent(
							node,
							fileKey,
							enrichmentOptions,
						);
					} catch {
						logger.warn("Enrichment failed, proceeding without token data");
					}
				}

				// Build variable name lookup (id → token name) for per-variant color
				// AND spacing collection. Two sources, in order of authority:
				//   1. Desktop Bridge local variables (Plugin API getLocalVariablesAsync) —
				//      works on EVERY Figma plan and is the only reliable id→name source.
				//      The REST /files/:key/variables/local endpoint is Enterprise-only
				//      (returns 403 on all other plans), so enrichment's variable map is
				//      almost always empty and bound colors would otherwise render as raw
				//      hex / raw VariableIDs.
				//   2. Enrichment variables_used — fallback for non-bridge (Cloud/Remote)
				//      paths. NOTE: entries key off variableId/variableName (NOT id/name),
				//      and their name is only useful when it actually resolved to a token
				//      name (not the raw VariableID).
				const varNameMap = new Map<string, string>();
				if (enrichedData?.variables_used) {
					for (const v of enrichedData.variables_used as any[]) {
						if (
							v.variableId &&
							v.variableName &&
							v.variableName !== v.variableId
						) {
							varNameMap.set(v.variableId, v.variableName);
						}
					}
				}
				if (getDesktopConnector) {
					try {
						const connector = await getDesktopConnector();
						// Target the file being DOCUMENTED, not whichever file is active:
						// variable ids are file-local, so the active file's variables either
						// resolve nothing (every token prints as "—") or, on an id collision,
						// resolve to the wrong names. Rejects → caught → hex fallback.
						const varsResult = await connector.getVariables(fileKey);
						const varList =
							varsResult?.variables || varsResult?.result?.variables;
						if (Array.isArray(varList)) {
							for (const [id, name] of buildVariableNameMap(
								varList,
								varsResult?.variableCollections ||
									varsResult?.result?.variableCollections,
							))
								varNameMap.set(id, name);
							logger.info(
								{ count: varList.length },
								"Resolved variable names via Desktop Bridge for docs",
							);
						}
					} catch {
						logger.warn(
							"Could not load bridge variables for doc token names — colors may fall back to hex",
						);
					}
				}

				// Collect per-variant color/icon data. The REST response carries component
				// metadata next to the document — that's what names the icon actually sitting
				// in a slot, instead of guessing from its layer name.
				const componentLookup: ComponentLookup = {
					components: nodeData.components,
					componentSets: nodeData.componentSets,
				};
				const variantData = collectAllVariantData(
					node,
					varNameMap,
					componentLookup,
				);

				// Resolve clean component name (prefer set name over variant name)
				const componentName = resolveComponentName(
					node,
					setInfo.setName,
					codeInfo?.filePath
						?.split("/")
						.pop()
						?.replace(/\.\w+$/, ""),
				);

				// Prefer markdown description (has headers/bold markers for parsing) over plain text
				// REST API getNodes() often returns empty description for COMPONENT_SET nodes,
				// so fall back to Desktop Bridge plugin API which has the reliable description.
				let description =
					node.descriptionMarkdown ||
					node.description ||
					componentMeta?.description ||
					"";
				if (getDesktopConnector) {
					try {
						const connector = await getDesktopConnector();
						const bridgeResult = await connector.getComponentFromPluginUI(
							nodeId,
							fileKey,
						);
						if (bridgeResult.success && bridgeResult.component) {
							// Fetch description from bridge if REST API returned empty
							if (!description) {
								description =
									bridgeResult.component.descriptionMarkdown ||
									bridgeResult.component.description ||
									"";
								if (description) {
									logger.info(
										"Fetched description via Desktop Bridge (REST API returned empty)",
									);
								}
							}
							// Always fetch annotations from bridge (REST API never has them)
							if (
								bridgeResult.component.annotations &&
								bridgeResult.component.annotations.length > 0
							) {
								node.annotations = bridgeResult.component.annotations;
								logger.info(
									{ count: node.annotations.length },
									"Fetched annotations via Desktop Bridge for documentation",
								);
							}
						}
					} catch {
						logger.warn(
							"Desktop Bridge fetch failed, proceeding without bridge-sourced data",
						);
					}
				}
				// Strip any existing query (e.g. the connected file's ?node-id=<page>) before
				// appending the target node, otherwise the URL ends up with a doubled ?node-id=.
				const fileUrl_ = `${url.split("?")[0]}?node-id=${nodeId.replace(":", "-")}`;

				// Parse the component description for structured content
				const parsedDesc = parseComponentDescription(description);

				// Determine canonical source
				const hasCodeInfo = codeInfo !== undefined && codeInfo !== null;
				const hasFigmaData =
					node.type === "COMPONENT" || node.type === "COMPONENT_SET";
				const canonicalSource: "figma" | "code" | "reconciled" =
					hasFigmaData && hasCodeInfo
						? "reconciled"
						: hasCodeInfo
							? "code"
							: "figma";

				// -------------------------------------------------------
				// Ongoing history (opt-in): Figma version history + git log
				// -------------------------------------------------------
				// Both are best-effort. Neither is allowed to fail doc
				// generation — the builders return notes instead of throwing.
				let designHistory: DesignHistoryResult | null = null;
				let gitHistory: GitHistoryResult | null = null;

				if (history?.figma) {
					// Scope to the COMPONENT_SET when there is one: variant node IDs
					// churn as variants are added and removed, so the set is the
					// stable identity to track across versions.
					const historyNodeId = setInfo.setNodeId || nodeId;
					designHistory = await buildDesignHistory(
						api,
						fileKey,
						[historyNodeId],
						{
							versions: history.versions,
							includeAutosaves: history.includeAutosaves,
							mode: history.mode,
						},
					);
				}

				if (history?.git) {
					if (isRemoteMode) {
						gitHistory = {
							entries: [],
							notes: [
								"Git history is unavailable in remote/cloud mode — the Worker runtime has no filesystem or git binary. Run the MCP server locally to include code history.",
							],
							_meta: { repo_root: null, paths: [], followed_renames: false },
						};
					} else {
						// Prefer explicit paths; otherwise derive them from the code-side
						// info the caller already supplies for the implementation section.
						const derivedPaths =
							history.gitPaths && history.gitPaths.length > 0
								? history.gitPaths
								: [
										...(codeInfo?.filePath ? [codeInfo.filePath] : []),
										...(codeInfo?.sourceFiles?.map((f) => f.path) ?? []),
									];
						gitHistory = await buildGitHistory({
							paths: derivedPaths,
							limit: history.gitLimit,
							repoPath: history.repoPath,
						});
					}
				}

				// Newest Figma version that actually touched this component. Surfaced
				// in frontmatter as design provenance — deliberately NOT merged into
				// the code-side semver `version` field, which means something else.
				const latestDesignVersion = designHistory?.entries[0] ?? null;

				// Pin the code side to a commit and build stable links (local mode only —
				// the Worker has no filesystem). Only files git actually TRACKS get links:
				// code read from an installed package (node_modules) or an unrelated
				// working directory is shown as a path, never as a guessed URL.
				let sourceRevision: SourceRevision | null = null;
				const codePaths = [
					...(codeInfo?.filePath ? [codeInfo.filePath] : []),
					...(codeInfo?.sourceFiles?.map((f) => f.path) ?? []),
				];
				// Which repo? An explicit history.repoPath, or the repo that CONTAINS an
				// absolute path. Never the server's own working directory: relative paths
				// resolved there could match a same-named file in an unrelated project
				// and pin the page to the wrong history.
				const firstAbsolute = codePaths.find((p) => isAbsolute(p));
				const repoPathForLinks =
					history?.repoPath ??
					(firstAbsolute ? dirname(firstAbsolute) : undefined);
				if (!isRemoteMode && codePaths.length > 0 && repoPathForLinks) {
					sourceRevision = await resolveSourceRevision({
						paths: codePaths,
						repoPath: repoPathForLinks,
					}).catch(() => null);
					if (sourceRevision && sourceRevision.tracked.size === 0)
						sourceRevision = null;
				}
				const sourceUrl = (path: string): string | null => {
					const rel = sourceRevision?.tracked.get(path);
					return rel && sourceRevision ? blobUrl(sourceRevision, rel) : null;
				};

				// Resolve sections with defaults
				const s: DocSections = {
					overview: true,
					anatomy: true,
					statesAndVariants: true,
					visualSpecs: true,
					typography: true,
					contentGuidelines: true,
					behavior: false,
					implementation: true,
					accessibility: true,
					relatedComponents: false,
					changelog: true,
					parity: true,
					...sections,
				};

				// Build markdown
				const parts: string[] = [];
				const includedSections: string[] = [];

				if (includeFrontmatter) {
					const atomicLevel = await detectAtomicLevel(
						api,
						fileKey,
						nodeId,
						setInfo.setNodeId,
						componentMeta,
						allComponentsMeta,
					);
					parts.push(
						generateFrontmatter(
							componentName,
							description,
							node,
							componentMeta,
							fileUrl_,
							codeInfo,
							canonicalSource,
							atomicLevel,
							latestDesignVersion,
							sourceRevision,
							repoPathForLinks,
						),
					);
					parts.push("");
				}

				if (s.overview) {
					parts.push(
						generateOverviewSection(
							componentName,
							description,
							fileUrl_,
							parsedDesc,
							codeInfo,
							sourceUrl,
							repoPathForLinks,
						),
					);
					includedSections.push("overview");
				}

				if (s.anatomy) {
					const anatomySection = generateAnatomySection(node, fetchDepth);
					if (anatomySection.trim()) {
						parts.push(anatomySection);
						includedSections.push("anatomy");
					}
				}

				if (s.statesAndVariants) {
					const variantsSection = generateStatesAndVariantsSection(
						nodeForVariants,
						variantData,
						componentLookup,
					);
					if (variantsSection) {
						parts.push(variantsSection);
						includedSections.push("statesAndVariants");
					}
				}

				if (s.visualSpecs) {
					parts.push(
						generateVisualSpecsSection(
							nodeForVisual,
							enrichedData,
							variantData,
							varNameMap,
							node,
						),
					);
					includedSections.push("visualSpecs");
				}

				if (s.typography) {
					const typoSection = generateTypographySection(node);
					if (typoSection) {
						parts.push(typoSection);
						includedSections.push("typography");
					}
				}

				if (s.contentGuidelines) {
					const contentSection = generateContentGuidelinesSection(parsedDesc);
					if (contentSection) {
						parts.push(contentSection);
						includedSections.push("contentGuidelines");
					}
				}

				if (s.implementation && codeInfo) {
					parts.push(
						generateImplementationSection(
							codeInfo,
							repoPathForLinks ?? history?.repoPath,
						),
					);
					includedSections.push("implementation");
				}

				if (s.accessibility) {
					parts.push(generateAccessibilitySection(node, parsedDesc, codeInfo));
					includedSections.push("accessibility");
				}

				if (s.designAnnotations !== false) {
					const annotationsSection = generateDesignAnnotationsSection(node);
					parts.push(annotationsSection);
					includedSections.push("designAnnotations");
				}

				if (s.parity && hasCodeInfo && hasFigmaData && codeInfo) {
					// nodeForVariants carries the SET's property definitions when a single variant was requested
					const paritySection = generateParitySection(
						nodeForVariants,
						codeInfo,
					);
					if (paritySection) {
						parts.push(paritySection);
						includedSections.push("parity");
					}
				}

				if (s.changelog) {
					// When either history source was requested, emit the richer "## History"
					// section (which folds any manual codeInfo.changelog in as release notes).
					// Otherwise fall through to the original pass-through "## Changelog" so
					// existing callers get byte-identical output.
					if (designHistory || gitHistory) {
						const historySection = formatHistorySection({
							componentName,
							design: designHistory,
							git: gitHistory,
							commitLink: (sha) =>
								sourceRevision ? commitUrl(sourceRevision, sha) : null,
							showPath: (p) =>
								displayPath(p, gitHistory?._meta.repo_root ?? repoPathForLinks),
							manual: codeInfo?.changelog ?? null,
						});
						if (historySection.trim()) {
							parts.push(historySection);
							includedSections.push("history");
						}
					} else if (codeInfo?.changelog) {
						parts.push(generateChangelogSection(codeInfo));
						includedSections.push("changelog");
					}
				}

				const markdown = parts.join("\n");
				const sanitizedName = sanitizeComponentName(componentName);
				const suggestedPath =
					outputPath || `docs/components/${sanitizedName}.md`;

				// Build enhanced AI instruction
				const aiInstParts = [
					`Documentation generated for ${componentName} component (canonical source: ${canonicalSource}).`,
					`Ask the user where they'd like to save this file. Suggested path: ${suggestedPath}`,
				];
				if (!history?.figma && !history?.git) {
					aiInstParts.push(
						"",
						"To include an ongoing changelog, call again with history: { figma: true } to pull per-version design changes from Figma version history, and/or history: { git: true } (with codeInfo.filePath set) to pull recent commits for the component's source files.",
					);
				}
				if (designHistory && designHistory.entries.length === 0) {
					aiInstParts.push(
						"",
						`Design history returned no rows. ${designHistory.notes.join(" ")}`,
					);
				}
				if (gitHistory && gitHistory.entries.length === 0) {
					aiInstParts.push(
						"",
						`Git history returned no rows. ${gitHistory.notes.join(" ")}`,
					);
				}
				if (!hasCodeInfo) {
					aiInstParts.push(
						"",
						"To enhance this documentation, read the component's source code and call this tool again with codeInfo including:",
						"- filePath: path to the main component file",
						"- importStatement: how to import the component",
						"- props: component API (name, type, required, defaultValue, description)",
						"- variantDefinition: CVA or variant definition code block",
						"- subComponents: sub-components with their props (e.g., AlertTitle, AlertDescription)",
						"- sourceFiles: all related source files with roles",
						"- baseComponent: base component attribution (e.g., shadcn/ui)",
						"- usageExamples: code examples for each variant/use case",
					);
				}

				const result: DocGenerationResult = {
					componentName,
					figmaNodeId: nodeId,
					fileKey,
					timestamp: new Date().toISOString(),
					markdown,
					includedSections,
					canonicalSource,
					dataSourceSummary: {
						figmaEnriched: enrichedData !== null,
						hasCodeInfo,
						variablesIncluded: enrichedData?.variables_used !== undefined,
						stylesIncluded: enrichedData?.styles_used !== undefined,
					},
					...(designHistory || gitHistory
						? {
								historySummary: {
									design: designHistory
										? {
												requested: true,
												entries: designHistory.entries.length,
												versionsScanned: designHistory._meta.versions_scanned,
												apiCalls: designHistory._meta.api_calls,
												usedAutosaveFallback:
													designHistory._meta.used_autosave_fallback === true,
												latestVersionId:
													latestDesignVersion?.version_id ?? null,
												notes: designHistory.notes,
											}
										: null,
									git: gitHistory
										? {
												requested: true,
												entries: gitHistory.entries.length,
												repoRoot: gitHistory._meta.repo_root,
												paths: gitHistory._meta.paths,
												notes: gitHistory.notes,
											}
										: null,
								},
							}
						: {}),
					suggestedOutputPath: suggestedPath,
					ai_instruction: aiInstParts.join("\n"),
				};

				return {
					content: [{ type: "text", text: JSON.stringify(result) }],
				};
			} catch (error) {
				const message = error instanceof Error ? error.message : String(error);
				logger.error(
					{ error: message, nodeId },
					"Documentation generation failed",
				);
				return {
					content: [
						{
							type: "text",
							text: JSON.stringify({
								error: message,
								ai_instruction: `Documentation generation failed: ${message}. Verify the nodeId is correct and the Figma file is accessible.`,
							}),
						},
					],
					isError: true,
				};
			}
		},
	);
}
