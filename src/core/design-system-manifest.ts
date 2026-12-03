/**
 * Design System Manifest Types
 *
 * A structured representation of a Figma design system that enables
 * high-fidelity AI-assisted design generation.
 */

import { pickDefaultVariant } from "./adherence/matching.js";

// ============================================================================
// TOKEN TYPES
// ============================================================================

export interface ColorToken {
	name: string;
	/** Hex color like "#3B82F6"; null for an alias whose target isn't among the file's variables. */
	value: string | null;
	variableId?: string;
	description?: string;
	scopes?: string[];  // e.g., ["FRAME_FILL", "TEXT_FILL"]
	/** Set when the variable's name is used in several collections: `name` is then "Collection/name". */
	collection?: string;
}

export interface SpacingToken {
	name: string;
	/** Pixel value; null for an alias whose target isn't among the file's variables. */
	value: number | null;
	variableId?: string;
	description?: string;
	/** Set when the variable's name is used in several collections: `name` is then "Collection/name". */
	collection?: string;
}

export interface TypographyToken {
	name: string;
	fontFamily: string;
	fontSize: number;
	/** Font style name as Figma has it ("Semi Bold"), when read from a text style. */
	fontStyle?: string;
	fontWeight?: number;
	lineHeight?: number | { value: number; unit: 'PIXELS' | 'PERCENT' | 'AUTO' };
	letterSpacing?: number;
	textCase?: 'ORIGINAL' | 'UPPER' | 'LOWER' | 'TITLE';
	textDecoration?: 'NONE' | 'UNDERLINE' | 'STRIKETHROUGH';
	styleId?: string;
	description?: string;
}

export interface EffectToken {
	name: string;
	type: 'DROP_SHADOW' | 'INNER_SHADOW' | 'LAYER_BLUR' | 'BACKGROUND_BLUR';
	effects: Array<{
		type: string;
		color?: { r: number; g: number; b: number; a: number };
		offset?: { x: number; y: number };
		radius?: number;
		spread?: number;
		visible?: boolean;
	}>;
	styleId?: string;
	description?: string;
}

export interface TokenCollection {
	id: string;
	name: string;
	modes: Array<{
		modeId: string;
		name: string;
	}>;
	defaultModeId: string;
}

// ============================================================================
// COMPONENT TYPES
// ============================================================================

export interface ComponentVariant {
	name: string;
	values: string[];
	defaultValue?: string;
}

export interface ComponentProperty {
	name: string;
	type: 'TEXT' | 'BOOLEAN' | 'INSTANCE_SWAP' | 'VARIANT' | 'SLOT';
	defaultValue?: string | boolean;
	options?: string[];  // For INSTANCE_SWAP, available component keys
}

/** A native slot: the SLOT property and the layer that holds its content. */
export interface ComponentSlot {
	/** The slot layer's name (the property name when no layer was found) */
	name: string;
	/** Full property key, as setProperties() takes it */
	propertyName: string | null;
	description?: string;
	/** Components the slot prefers: [{ type, key }] */
	preferredValues?: unknown[];
}

export interface ComponentSpec {
	key: string;  // For figma.importComponentByKeyAsync()
	nodeId: string;
	name: string;
	description?: string;
	variants?: ComponentVariant[];
	/** BOOLEAN / TEXT / INSTANCE_SWAP / SLOT properties, with the full key ("Label#12:3") */
	properties?: ComponentProperty[];
	slots?: ComponentSlot[];
	defaultSize?: { width: number; height: number };
	boundVariables?: Record<string, string>;  // Property -> Variable ID
	usage?: string;  // AI guidance on when to use this component
	category?: string;  // e.g., "Buttons", "Inputs", "Cards"
}

export interface ComponentSet {
	key: string;
	nodeId: string;
	name: string;
	description?: string;
	variants: ComponentSpec[];
	variantAxes: ComponentVariant[];
	/** The set's BOOLEAN / TEXT / INSTANCE_SWAP / SLOT properties (variant properties are in variantAxes) */
	properties?: ComponentProperty[];
	slots?: ComponentSlot[];
}

// ============================================================================
// PATTERN TYPES
// ============================================================================

export interface LayoutPattern {
	name: string;
	description: string;
	properties: {
		padding?: string | number;  // Token name or pixel value
		gap?: string | number;
		borderRadius?: number;
		background?: string;  // Token name
		shadow?: string;  // Token name
		layoutMode?: 'HORIZONTAL' | 'VERTICAL' | 'NONE';
		primaryAxisAlign?: 'MIN' | 'CENTER' | 'MAX' | 'SPACE_BETWEEN';
		counterAxisAlign?: 'MIN' | 'CENTER' | 'MAX' | 'BASELINE';
	};
	usage?: string;
}

// ============================================================================
// DESIGN RULES
// ============================================================================

export interface DesignRule {
	category: 'spacing' | 'color' | 'typography' | 'component' | 'layout';
	rule: string;
	priority: 'required' | 'recommended' | 'optional';
	examples?: string[];
}

// ============================================================================
// MAIN MANIFEST TYPE
// ============================================================================

export interface DesignSystemManifest {
	// Metadata
	version: string;
	generatedAt: number;
	fileKey: string;
	fileName?: string;
	fileUrl?: string;

	// Token Collections
	collections: TokenCollection[];

	// Tokens by Type
	tokens: {
		colors: Record<string, ColorToken>;
		spacing: Record<string, SpacingToken>;
		typography: Record<string, TypographyToken>;
		effects: Record<string, EffectToken>;
		other: Record<string, {
			name: string;
			type: string;
			value: any;
			variableId?: string;
			collection?: string;
		}>;
	};

	// Components
	components: Record<string, ComponentSpec>;
	componentSets: Record<string, ComponentSet>;

	// Patterns (detected or manually defined)
	patterns: Record<string, LayoutPattern>;

	// Design Rules
	rules: DesignRule[];

	// Summary for AI context
	summary: {
		totalTokens: number;
		totalComponents: number;
		totalComponentSets: number;
		colorPalette: string[];  // Main color tokens
		spacingScale: number[];  // Available spacing values
		typographyScale: string[];  // Typography style names
		componentCategories: string[];
	};
}

// ============================================================================
// MANIFEST GENERATION OPTIONS
// ============================================================================

export interface ManifestGenerationOptions {
	includeTokens?: boolean;
	includeComponents?: boolean;
	includeStyles?: boolean;
	includePatterns?: boolean;
	componentCategories?: string[];  // Filter to specific categories
	tokenCollections?: string[];  // Filter to specific collections
	inferPatterns?: boolean;  // Auto-detect common patterns
	verbose?: boolean;  // Include all details vs summary
}

// ============================================================================
// DESIGN SYSTEM CACHE
// ============================================================================

export interface ManifestCacheEntry {
	manifest: DesignSystemManifest;
	timestamp: number;
	fileKey: string;
	rawComponents?: {
		components: any[];
		componentSets: any[];
	};
}

/**
 * Cache for design system manifests with TTL-based invalidation.
 * Singleton pattern to share cache across tool calls.
 */
export class DesignSystemManifestCache {
	private static instance: DesignSystemManifestCache;
	private cache: Map<string, ManifestCacheEntry> = new Map();
	private readonly TTL_MS = 5 * 60 * 1000; // 5 minutes

	private constructor() {}

	static getInstance(): DesignSystemManifestCache {
		if (!DesignSystemManifestCache.instance) {
			DesignSystemManifestCache.instance = new DesignSystemManifestCache();
		}
		return DesignSystemManifestCache.instance;
	}

	get(fileKey: string): ManifestCacheEntry | null {
		const entry = this.cache.get(fileKey);
		if (!entry) return null;
		if (!this.isValid(entry)) {
			this.cache.delete(fileKey);
			return null;
		}
		return entry;
	}

	set(fileKey: string, manifest: DesignSystemManifest, rawComponents?: { components: any[]; componentSets: any[] }): void {
		this.cache.set(fileKey, {
			manifest,
			timestamp: Date.now(),
			fileKey,
			rawComponents,
		});
	}

	invalidate(fileKey: string): void {
		this.cache.delete(fileKey);
	}

	invalidateAll(): void {
		this.cache.clear();
	}

	isValid(entry: ManifestCacheEntry): boolean {
		return Date.now() - entry.timestamp < this.TTL_MS;
	}

	getStats(): { fileKey: string; age: number; componentCount: number; tokenCount: number }[] {
		const stats: { fileKey: string; age: number; componentCount: number; tokenCount: number }[] = [];
		for (const [fileKey, entry] of this.cache) {
			stats.push({
				fileKey,
				age: Math.round((Date.now() - entry.timestamp) / 1000),
				componentCount: entry.manifest.summary.totalComponents + entry.manifest.summary.totalComponentSets,
				tokenCount: entry.manifest.summary.totalTokens,
			});
		}
		return stats;
	}
}

// ============================================================================
// COMPONENT SEARCH UTILITIES
// ============================================================================

export interface ComponentSearchResult {
	name: string;
	key: string;
	nodeId: string;
	type: 'component' | 'componentSet';
	description?: string;
	descriptionTruncated?: boolean;
	category?: string;
	variantCount?: number;
	defaultSize?: { width: number; height: number };
}

/**
 * Decide whether a component search can be answered from this manifest.
 *
 * When the components fetch failed (`loadWarning` set) and the manifest holds
 * no components at all, there is nothing to search — and an empty result list
 * would read as "no such component exists". Returns the error message to
 * surface in that case, or null when the search can proceed (including a
 * genuinely empty file, which loads WITHOUT a warning).
 */
/**
 * Unwrap a connector.getVariables() response. That call runs through
 * EXECUTE_CODE, whose reply nests the script's return value under `result`
 * ({ success, result: { variables, variableCollections } }). Reading `.data`
 * instead (as the design-system cache did) silently yields zero tokens.
 */
export function unwrapBridgeVariables(raw: any): { variables: any[]; variableCollections: any[] } | null {
	const data = raw?.result?.variables ? raw.result : raw?.data?.variables ? raw.data : raw;
	if (!data || data.success === false || !Array.isArray(data.variables)) return null;
	return { variables: data.variables, variableCollections: data.variableCollections || [] };
}

/**
 * Add the file's variables to the manifest as tokens, with their default-mode
 * values. Both design-system loaders use this.
 *
 * Tokens are keyed by variable name. A name used in more than one collection
 * (a library can hold "semantic/color/background/weak" in two) is keyed and
 * named "Collection/name", the form figma_bind_tokens takes: under the bare
 * name the later variable overwrote the earlier one, so one value came back
 * for two tokens and the counts ran low.
 */
export function addVariablesToManifest(
	manifest: DesignSystemManifest,
	variablesData: { variables?: any[]; variableCollections?: any[] } | null | undefined,
): void {
	if (!variablesData) return;
	for (const collection of variablesData.variableCollections || []) {
		manifest.collections.push({
			id: collection.id,
			name: collection.name,
			modes: (collection.modes || []).map((m: any) => ({ modeId: m.modeId, name: m.name })),
			defaultModeId: collection.defaultModeId,
		});
	}
	const variables = variablesData.variables || [];
	const collectionOf = new Map(manifest.collections.map((c) => [c.id, c]));
	const uses = new Map<string, number>();
	for (const v of variables) uses.set(v.name, (uses.get(v.name) ?? 0) + 1);
	const taken = new Set<string>();
	// Default-mode values with aliases followed. A semantic token is usually an
	// alias: stored unresolved, every such number read 0 and every such string
	// was an alias object.
	const resolve = makeFigmaValueResolver(variables, manifest.collections);
	const known = <T>(v: T | undefined | null): T | null => (v === undefined || v === null ? null : v);
	for (const variable of variables) {
		const collection = collectionOf.get(variable.variableCollectionId);
		const repeated = (uses.get(variable.name) ?? 0) > 1 && !!collection;
		let tokenName: string = repeated ? `${collection!.name}/${variable.name}` : variable.name;
		// Two collections with one name, or no collection to name: the id tells them apart.
		if (taken.has(tokenName)) tokenName = `${tokenName} (${variable.id})`;
		taken.add(tokenName);
		const where = repeated ? { collection: collection!.name } : {};
		const defaultValue = collection?.defaultModeId ? variable.valuesByMode?.[collection.defaultModeId] : undefined;

		const resolved = resolve(defaultValue);
		if (variable.resolvedType === 'COLOR') {
			manifest.tokens.colors[tokenName] = { name: tokenName, value: known(resolved) === null ? null : colorValueToHex(resolved), variableId: variable.id, scopes: variable.scopes, ...where };
		} else if ((variable.resolvedType === 'FLOAT' || variable.resolvedType === 'STRING') && isTypographyVariable(variable)) {
			// A font size or weight is a typography token, not spacing.
			manifest.tokens.other[tokenName] = { name: tokenName, type: 'typography', value: known(resolved), variableId: variable.id, ...where };
		} else if (variable.resolvedType === 'FLOAT') {
			const value = typeof resolved === 'number' ? resolved : null;
			const kind = numberKind(variable, collection?.name);
			// Spacing is what gaps and padding take. A radius, a size, an opacity or a
			// rotation angle is a number of another kind: they all used to count as spacing.
			if (kind === 'spacing') manifest.tokens.spacing[tokenName] = { name: tokenName, value, variableId: variable.id, ...where };
			else manifest.tokens.other[tokenName] = { name: tokenName, type: kind, value, variableId: variable.id, ...where };
		}
	}
}

/**
 * What a component offers besides its variants, as the plugin read it: the
 * BOOLEAN / TEXT / INSTANCE_SWAP / SLOT properties and the native slots.
 * VARIANT properties are left out, they are the entry's variantAxes.
 */
function componentContract(raw: any): { properties?: ComponentProperty[]; slots?: ComponentSlot[] } {
	const properties: ComponentProperty[] = (Array.isArray(raw?.properties) ? raw.properties : [])
		.filter((p: any) => p && typeof p.name === "string" && p.type !== "VARIANT")
		.map((p: any) => ({
			name: p.name,
			type: p.type,
			...(p.defaultValue !== undefined && p.defaultValue !== null ? { defaultValue: p.defaultValue } : {}),
		}));
	const slots: ComponentSlot[] = (Array.isArray(raw?.slots) ? raw.slots : [])
		.filter((sl: any) => sl && (sl.name || sl.propertyName))
		.map((sl: any) => ({
			name: sl.name ?? sl.propertyName,
			propertyName: sl.propertyName ?? null,
			...(sl.description ? { description: sl.description } : {}),
			...(Array.isArray(sl.preferredValues) && sl.preferredValues.length ? { preferredValues: sl.preferredValues } : {}),
		}));
	return {
		...(properties.length ? { properties } : {}),
		...(slots.length ? { slots } : {}),
	};
}

/**
 * Put the plugin's component list (GET_LOCAL_COMPONENTS) into the manifest.
 *
 * The one place this mapping lives. It used to be written out twice and both
 * copies kept key, name, variants and axes only, so figma_get_component_details
 * never returned the properties its description promises (Card came back
 * without its Image and Footer switches) and the resolve catalog built from the
 * manifest had no properties to check a requested part against.
 *
 * Keyed by component key (unique): same-named components on different pages
 * would overwrite each other under a name key.
 */
export function addComponentsToManifest(
	manifest: DesignSystemManifest,
	raw: { components?: any[]; componentSets?: any[] },
): void {
	for (const comp of raw.components ?? []) {
		manifest.components[comp.key || comp.nodeId] = {
			key: comp.key,
			nodeId: comp.nodeId,
			name: comp.name,
			description: comp.description || undefined,
			defaultSize: { width: comp.width, height: comp.height },
			...componentContract(comp),
		};
	}
	for (const compSet of raw.componentSets ?? []) {
		manifest.componentSets[compSet.key || compSet.nodeId] = {
			key: compSet.key,
			nodeId: compSet.nodeId,
			name: compSet.name,
			description: compSet.description || undefined,
			variants:
				compSet.variants?.map((v: any) => ({
					key: v.key,
					nodeId: v.nodeId,
					name: v.name,
				})) || [],
			variantAxes:
				compSet.variantAxes?.map((a: any) => ({
					name: a.name,
					values: a.values,
				})) || [],
			...componentContract(compSet),
		};
	}
}

export interface ManifestComponentMatch {
	component: ComponentSet | ComponentSpec;
	isComponentSet: boolean;
	/** The variant a variant key pointed at, when the key was a variant's */
	matchedVariant?: { key: string; nodeId: string; name: string };
	/** Other components with the same name, when the lookup was by name */
	sameName: Array<{ key: string; nodeId: string; type: "componentSet" | "component" }>;
}

/**
 * Find a component in the manifest by key or by name.
 *
 * A key wins over a name when both are given (the old loop took whichever
 * matched first in file order). A variant's key finds its set. A name that
 * several components share returns the first, sets before components as
 * before, and lists the others so the caller can tell there was a choice.
 */
export function findManifestComponent(
	manifest: DesignSystemManifest,
	query: { componentKey?: string; componentName?: string },
): ManifestComponentMatch | null {
	const sets = Object.values(manifest.componentSets);
	const singles = Object.values(manifest.components);
	const { componentKey, componentName } = query;
	if (componentKey) {
		const set = sets.find((x) => x.key === componentKey);
		if (set) return { component: set, isComponentSet: true, sameName: [] };
		const single = singles.find((x) => x.key === componentKey);
		if (single) return { component: single, isComponentSet: false, sameName: [] };
		for (const candidate of sets) {
			const v = candidate.variants?.find((x) => x.key === componentKey);
			if (v) return { component: candidate, isComponentSet: true, matchedVariant: { key: v.key, nodeId: v.nodeId, name: v.name }, sameName: [] };
		}
	}
	if (componentName) {
		const named = [
			...sets.filter((x) => x.name === componentName).map((x) => ({ component: x as ComponentSet | ComponentSpec, isComponentSet: true })),
			...singles.filter((x) => x.name === componentName).map((x) => ({ component: x as ComponentSet | ComponentSpec, isComponentSet: false })),
		];
		if (named.length > 0) {
			return {
				...named[0],
				sameName: named.slice(1).map((m) => ({
					key: m.component.key,
					nodeId: m.component.nodeId,
					type: m.isComponentSet ? ("componentSet" as const) : ("component" as const),
				})),
			};
		}
	}
	return null;
}

/**
 * What figma_get_component_details tells the caller to place: the component,
 * or for a set one of its variants. A set's own key cannot be placed
 * (figma_instantiate_component takes a variant's), and the example used to
 * hand over exactly that key, with no node id, against what the resolve rules
 * and the generation skill say.
 *
 * The variant is the one the lookup key pointed at, else the default the
 * resolve catalog built from this manifest names (manifestCatalog uses the
 * same pick), so the two tools send the caller to one variant.
 */
export function componentInstantiation(match: ManifestComponentMatch): { key: string; nodeId: string; variant?: string; example: string } {
	const set = match.isComponentSet ? (match.component as ComponentSet) : null;
	const variant = set ? match.matchedVariant ?? pickDefaultVariant(set.variants ?? []) : undefined;
	const target = variant ?? match.component;
	// A component that isn't published can only be placed by node id
	const call = `Use figma_instantiate_component with componentKey: "${target.key}" and nodeId: "${target.nodeId}"`;
	if (!variant) return { key: target.key, nodeId: target.nodeId, example: call };
	return {
		key: variant.key,
		nodeId: variant.nodeId,
		variant: variant.name,
		example: `${call}: ${match.matchedVariant ? "the variant that key belongs to" : "the default variant"}. For another, use its key and nodeId from component.variants, never the set's.`,
	};
}

export function componentSearchLoadFailure(
	manifest: DesignSystemManifest,
	loadWarning: string | undefined,
): string | null {
	if (!loadWarning) return null;
	const loaded =
		Object.keys(manifest.components).length +
		Object.keys(manifest.componentSets).length;
	if (loaded > 0) return null;
	return `Component search could not run: ${loadWarning}`;
}

/**
 * Search components by name, category, or description
 */
export function searchComponents(
	manifest: DesignSystemManifest,
	query: string,
	options?: { category?: string; limit?: number; offset?: number; includePrivate?: boolean }
): { results: ComponentSearchResult[]; total: number; hasMore: boolean } {
	const limit = options?.limit ?? 10;
	const offset = options?.offset ?? 0;
	const queryLower = query.toLowerCase();
	const categoryLower = options?.category?.toLowerCase();

	const allResults: ComponentSearchResult[] = [];

	// Search component sets first (they're typically the main design system components).
	// Manifest maps are keyed by component key — always read names from the entry.
	for (const compSet of Object.values(manifest.componentSets)) {
		const nameLower = compSet.name.toLowerCase();
		const descLower = compSet.description?.toLowerCase() || '';

		const matchesQuery = !query || nameLower.includes(queryLower) || descLower.includes(queryLower);
		const matchesCategory = !categoryLower || inferCategory(compSet.name).toLowerCase().includes(categoryLower);

		if (matchesQuery && matchesCategory) {
			allResults.push({
				name: compSet.name,
				key: compSet.key,
				nodeId: compSet.nodeId,
				type: 'componentSet',
				description: compSet.description,
				category: inferCategory(compSet.name),
				variantCount: compSet.variants?.length || 0,
			});
		}
	}

	// Then search standalone components
	for (const comp of Object.values(manifest.components)) {
		const nameLower = comp.name.toLowerCase();
		const descLower = comp.description?.toLowerCase() || '';

		const matchesQuery = !query || nameLower.includes(queryLower) || descLower.includes(queryLower);
		const matchesCategory = !categoryLower || inferCategory(comp.name).toLowerCase().includes(categoryLower);

		if (matchesQuery && matchesCategory) {
			allResults.push({
				name: comp.name,
				key: comp.key,
				nodeId: comp.nodeId,
				type: 'component',
				description: comp.description,
				category: inferCategory(comp.name),
				defaultSize: comp.defaultSize,
			});
		}
	}

	// Rank by relevance (results used to come back in file order, so a set
	// whose DESCRIPTION mentioned "button" could outrank the Button set).
	// Stable sort: within a tier, sets stay ahead of standalone components.
	if (queryLower) {
		const tier = (r: ComponentSearchResult): number => {
			const n = r.name.toLowerCase();
			if (n === queryLower) return 0;
			if (n.startsWith(queryLower)) return 1;
			if (n.split(/[\s/_\-=,.]+/).includes(queryLower)) return 2;
			if (n.includes(queryLower)) return 3;
			return 4; // description-only match
		};
		allResults.sort((a, b) => tier(a) - tier(b));
	}

	// Private ("."/"_" prefixes) and archived/deprecated components aren't meant
	// for use; leave them out unless asked for.
	const visible = options?.includePrivate ? allResults : allResults.filter((r) => !isPrivateOrRetiredName(r.name));
	const total = visible.length;
	// A one-sentence teaser per hit; full text via figma_get_component_details.
	const paginatedResults = visible.slice(offset, offset + limit).map(compactSearchResult);
	const hasMore = offset + limit < total;

	return { results: paginatedResults, total, hasMore };
}

/** Private ("." / "_" prefixed segment) or archived / deprecated by name. */
export function isPrivateOrRetiredName(name: string): boolean {
	const segs = name.split("/").map((seg) => seg.trim());
	return (
		segs.some((seg) => /^[._]/.test(seg)) ||
		// A whole folder or name segment that marks retirement ("Archive/…", "Deprecated Button"),
		// not any name that merely contains the word ("Icons/Archive" is an archive icon).
		segs.slice(0, -1).some((seg) => /^(archived?|deprecated|old|legacy|do not use|don't use)$/i.test(seg)) ||
		/^(deprecated|archived)\b/i.test(segs[segs.length - 1] ?? "") ||
		/[([](deprecated|archived|do not use|don't use)[)\]]/i.test(name)
	);
}

/** First sentence of a description, at most 120 characters. */
export function descriptionTeaser(desc: string | undefined): string | undefined {
	if (!desc) return undefined;
	const first = desc.replace(/\s+/g, " ").trim().split(/(?<=[.!?])\s/)[0];
	return first.length > 120 ? `${first.slice(0, 117)}…` : first;
}

/** Search hit without fields the name already says (category) or that are noise. */
export function compactSearchResult<T extends { description?: string; category?: string; descriptionTruncated?: boolean }>(r: T): T {
	const { category: _c, descriptionTruncated: _t, ...rest } = r as any;
	const d = descriptionTeaser(r.description);
	return { ...rest, ...(d ? { description: d } : { description: undefined }) } as T;
}

/**
 * Infer category from component name (e.g., "Button/Primary" -> "Button")
 */
function inferCategory(name: string): string {
	const parts = name.split('/');
	return parts[0] || 'Uncategorized';
}

/**
 * Get unique categories from manifest
 */
export function getCategories(manifest: DesignSystemManifest): { name: string; componentCount: number; componentSetCount: number }[] {
	const categories = new Map<string, { componentCount: number; componentSetCount: number }>();

	for (const compSet of Object.values(manifest.componentSets)) {
		const cat = inferCategory(compSet.name);
		const existing = categories.get(cat) || { componentCount: 0, componentSetCount: 0 };
		existing.componentSetCount++;
		categories.set(cat, existing);
	}

	for (const comp of Object.values(manifest.components)) {
		const cat = inferCategory(comp.name);
		const existing = categories.get(cat) || { componentCount: 0, componentSetCount: 0 };
		existing.componentCount++;
		categories.set(cat, existing);
	}

	return Array.from(categories.entries())
		.map(([name, counts]) => ({ name, ...counts }))
		.sort((a, b) => (b.componentCount + b.componentSetCount) - (a.componentCount + a.componentSetCount));
}

/**
 * Get token categories and counts for summary
 */
export function getTokenSummary(manifest: DesignSystemManifest): {
	colors: { count: number; groups: string[] };
	spacing: { count: number; scale: number[] };
	/** Number variables that aren't spacing or typography, counted by kind (radius, size, borderWidth, opacity, effect, number). */
	otherNumbers?: Record<string, number>;
	typography: { count: number; groups: string[]; textStyles: number; variables: number };
	effects: { count: number };
	collections: string[];
	/** Mode names of the collections that have more than one, the default first. */
	collectionModes?: Record<string, string[]>;
} {
	// Group colors by prefix (e.g., "primary/500" -> "primary"). A name stored as
	// "Collection/name" is grouped by the variable's own path.
	const colorGroups = new Set<string>();
	for (const [name, token] of Object.entries(manifest.tokens.colors)) {
		const own = token.collection && name.startsWith(`${token.collection}/`) ? name.slice(token.collection.length + 1) : name;
		colorGroups.add(own.split('/')[0]);
	}

	// Typography = the file's text styles plus the variables that drive type
	// (font size, weight, line height…). Grouped by the path above the leaf
	// ("typography/heading/md/bold" -> "typography/heading"), since a top-level
	// prefix alone ("typography") says nothing.
	const typographyGroups = new Set<string>();
	const textStyleNames = Object.keys(manifest.tokens.typography);
	for (const name of textStyleNames) {
		const parts = name.split('/').map((p) => p.trim()).filter(Boolean);
		typographyGroups.add(parts.length > 2 ? parts.slice(0, 2).join('/') : parts[0] ?? name);
	}
	const typographyVariables = Object.values(manifest.tokens.other).filter((t) => t.type === 'typography').length;

	// Get spacing scale values
	const spacingValues = Object.values(manifest.tokens.spacing)
		.map(t => t.value)
		.filter((v): v is number => typeof v === 'number')
		.filter((v, i, arr) => arr.indexOf(v) === i)
		.sort((a, b) => a - b);

	// A component can depend on a mode ("Appearance": Default, Outlined…), so the
	// names are part of the picture. One-mode collections have nothing to choose.
	const collectionModes: Record<string, string[]> = {};
	for (const c of manifest.collections) {
		if (c.modes.length < 2) continue;
		const names = [...c.modes].sort((a, b) => Number(b.modeId === c.defaultModeId) - Number(a.modeId === c.defaultModeId)).map((m) => m.name);
		collectionModes[c.name in collectionModes ? `${c.name} (${c.id})` : c.name] = names;
	}

	const otherNumbers: Record<string, number> = {};
	for (const t of Object.values(manifest.tokens.other)) {
		if (t.type !== 'typography') otherNumbers[t.type] = (otherNumbers[t.type] ?? 0) + 1;
	}

	return {
		colors: {
			count: Object.keys(manifest.tokens.colors).length,
			groups: Array.from(colorGroups).slice(0, 10),
		},
		spacing: {
			count: Object.keys(manifest.tokens.spacing).length,
			scale: spacingValues.slice(0, 15),
		},
		...(Object.keys(otherNumbers).length ? { otherNumbers } : {}),
		typography: {
			count: textStyleNames.length + typographyVariables,
			groups: Array.from(typographyGroups).slice(0, 10),
			textStyles: textStyleNames.length,
			variables: typographyVariables,
		},
		effects: {
			count: Object.keys(manifest.tokens.effects).length,
		},
		collections: manifest.collections.map(c => c.name),
		...(Object.keys(collectionModes).length ? { collectionModes } : {}),
	};
}

/**
 * Token values for figma_get_token_values: names and default-mode values by
 * type, at most `limit` per group (50 by default, 100 at most).
 *
 * `numbers` holds the number variables that are neither spacing nor typography
 * (a radius, a size, a border width, an opacity…), each with its kind. They come
 * with "spacing" as well as "all": that is where a caller looked for them while
 * every number counted as spacing.
 */
export function getTokenValues(
	manifest: DesignSystemManifest,
	opts: { type?: 'colors' | 'spacing' | 'typography' | 'all'; filter?: string; limit?: number } = {},
): Record<string, Record<string, unknown>> {
	const type = opts.type ?? 'all';
	const limit = Math.min(opts.limit || 50, 100);
	const filter = opts.filter?.toLowerCase();
	const pick = <T>(bucket: Record<string, T>, into: Record<string, unknown>, shape: (t: T) => unknown | undefined) => {
		let count = Object.keys(into).length;
		for (const [name, token] of Object.entries(bucket)) {
			if (count >= limit) break;
			if (filter && !name.toLowerCase().includes(filter)) continue;
			const value = shape(token);
			if (value === undefined) continue;
			into[name] = value;
			count++;
		}
		return into;
	};
	const { tokens } = manifest;
	const result: Record<string, Record<string, unknown>> = {};
	if (type === 'colors' || type === 'all') result.colors = pick(tokens.colors, {}, (t) => ({ value: t.value, scopes: t.scopes }));
	if (type === 'spacing' || type === 'all') {
		result.spacing = pick(tokens.spacing, {}, (t) => ({ value: t.value }));
		const numbers = pick(tokens.other, {}, (t) => (t.type === 'typography' ? undefined : { value: t.value, kind: t.type }));
		if (Object.keys(numbers).length) result.numbers = numbers;
	}
	if (type === 'typography' || type === 'all') {
		// Text styles, then the variables that drive type (font size, weight…).
		const typography = pick(tokens.typography, {}, (t) => ({ textStyle: true, fontFamily: t.fontFamily, fontStyle: t.fontStyle, fontSize: t.fontSize, styleId: t.styleId }));
		result.typography = pick(tokens.other, typography, (t) => (t.type === 'typography' ? { value: t.value } : undefined));
	}
	return result;
}

/**
 * The hint sent with figma_get_token_values. It tells the caller to use the
 * values, so it also says what a null is: not a value to type.
 */
export function tokenValuesHint(tokens: Record<string, Record<string, unknown>>): string {
	const unknown = Object.values(tokens).some((group) => Object.values(group).some((t: any) => t && t.value === null));
	return 'Use these exact token names and values when generating designs.'
		+ (unknown ? " A null value is an alias to a variable this file doesn't hold (a library's): bind that token by name, don't type a value for it." : '');
}

// ============================================================================
// SUMMARY BUILDING (figma_get_design_system_summary)
// ============================================================================

/** Scopes that make a number or string variable a typography token, not a spacing one. */
const TYPOGRAPHY_SCOPES = new Set([
	'FONT_FAMILY', 'FONT_STYLE', 'FONT_WEIGHT', 'FONT_SIZE', 'LINE_HEIGHT', 'LETTER_SPACING',
	'PARAGRAPH_SPACING', 'PARAGRAPH_INDENT', 'FONT_VARIATIONS',
]);
const TYPOGRAPHY_NAME = /(^|[\/\-_. ])(typography|font|line[-_ ]?height|letter[-_ ]?spacing|text[-_ ]?size|type[-_ ]?scale)([\/\-_. ]|$)/i;

/**
 * Is this FLOAT / STRING variable a typography token (a font size, weight, line
 * height, family)? By its scopes when it has specific ones, else by its name.
 */
export function isTypographyVariable(variable: { name: string; scopes?: string[] }): boolean {
	const scopes = (variable.scopes ?? []).filter((s) => s !== 'ALL_SCOPES');
	if (scopes.length > 0) return scopes.every((s) => TYPOGRAPHY_SCOPES.has(s));
	return TYPOGRAPHY_NAME.test(variable.name);
}

/** What a non-typography number variable is for. */
export type NumberKind = 'spacing' | 'radius' | 'borderWidth' | 'size' | 'opacity' | 'effect' | 'number';
const SCOPE_KINDS: Array<[string, NumberKind]> = [
	['GAP', 'spacing'], ['CORNER_RADIUS', 'radius'], ['STROKE_FLOAT', 'borderWidth'], ['WIDTH_HEIGHT', 'size'], ['OPACITY', 'opacity'], ['EFFECT_FLOAT', 'effect'],
];
const named = (words: string) => new RegExp(`(^|[^a-z])(${words})([^a-z]|$)`, 'i');
const NAME_KINDS: Array<[RegExp, NumberKind]> = [
	[/(^|[^a-z])(border|stroke|outline)[^a-z]*(width|weight|thickness)([^a-z]|$)/i, 'borderWidth'],
	[named('radius|radii|rounded|rounding|corner'), 'radius'],
	[named('space|spaces|spacing|spacer|gap|gutter|padding|margin|inset'), 'spacing'],
	[named('opacity|alpha'), 'opacity'],
	[named('size|sizes|sizing|width|height|dimension|dimensions|breakpoint|breakpoints'), 'size'],
];
const kindByName = (name: string | undefined): NumberKind | undefined => {
	if (!name) return undefined;
	const spaced = name.replace(/([a-z0-9])([A-Z])/g, '$1 $2');
	return NAME_KINDS.find(([re]) => re.test(spaced))?.[1];
};

/**
 * The kind of a number variable: by its scopes when it has specific ones (GAP is
 * spacing, CORNER_RADIUS a radius…), else by its name, else by its collection's
 * name ("Spacing/4"). With several scopes the name picks among them. A number
 * nothing identifies (an angle, a multiplier) is just a "number".
 */
export function numberKind(variable: { name: string; scopes?: string[] }, collectionName?: string): NumberKind {
	const byName = kindByName(variable.name) ?? kindByName(collectionName);
	const byScope = SCOPE_KINDS.filter(([scope]) => (variable.scopes ?? []).includes(scope)).map(([, kind]) => kind);
	if (byScope.length === 0) return byName ?? 'number';
	return byName && byScope.includes(byName) ? byName : byScope[0];
}

/**
 * Plugin script: the file's local text and effect styles (names and the few
 * metrics a summary needs). Runs through code execution, so it works with any
 * plugin version.
 */
export const LOCAL_STYLES_SCRIPT = `const text = (await figma.getLocalTextStylesAsync()).slice(0, 2000).map(s => ({ id: s.id, name: s.name, fontFamily: s.fontName ? s.fontName.family : null, fontStyle: s.fontName ? s.fontName.style : null, fontSize: typeof s.fontSize === "number" ? s.fontSize : null }));
const effect = (await figma.getLocalEffectStylesAsync()).slice(0, 2000).map(s => ({ id: s.id, name: s.name, effects: (s.effects || []).map(e => ({ type: e.type })) }));
return { text, effect };`;

/** Add the file's text and effect styles to the manifest as typography / effect tokens. */
export function addStyleTokens(
	manifest: DesignSystemManifest,
	styles: { text?: Array<{ id?: string; name: string; fontFamily?: string | null; fontStyle?: string | null; fontSize?: number | null }>; effect?: Array<{ id?: string; name: string; effects?: Array<{ type: string }> }> } | null | undefined,
): void {
	// Two styles can share a name; the second would overwrite the first, so it is keyed with its id.
	const keyFor = (bucket: Record<string, unknown>, s: { id?: string; name: string }) => (s.name in bucket && s.id ? `${s.name} (${s.id})` : s.name);
	for (const s of styles?.text ?? []) {
		if (!s || typeof s.name !== 'string') continue;
		manifest.tokens.typography[keyFor(manifest.tokens.typography, s)] = {
			name: s.name,
			fontFamily: s.fontFamily ?? '',
			fontSize: typeof s.fontSize === 'number' ? s.fontSize : 0,
			...(s.fontStyle ? { fontStyle: s.fontStyle } : {}),
			...(s.id ? { styleId: s.id } : {}),
		};
	}
	for (const s of styles?.effect ?? []) {
		if (!s || typeof s.name !== 'string') continue;
		const first = s.effects?.[0]?.type;
		manifest.tokens.effects[keyFor(manifest.tokens.effects, s)] = {
			name: s.name,
			type: (first === 'INNER_SHADOW' || first === 'LAYER_BLUR' || first === 'BACKGROUND_BLUR' ? first : 'DROP_SHADOW') as EffectToken['type'],
			effects: (s.effects ?? []).map((e) => ({ type: e.type })),
			...(s.id ? { styleId: s.id } : {}),
		};
	}
}

/** Read the styles through the bridge and add them. Best-effort: a failure leaves the buckets empty and is returned. */
export async function loadStyleTokens(connector: any, manifest: DesignSystemManifest, fileKey?: string): Promise<string | null> {
	try {
		const res = await connector.executeCodeViaUI(LOCAL_STYLES_SCRIPT, 15000, fileKey);
		if (res && typeof res === 'object' && res.success === false) return res.error || 'styles script failed';
		const value = res && typeof res === 'object' && 'result' in res ? res.result : res;
		if (!value || typeof value !== 'object') return 'styles script returned nothing';
		addStyleTokens(manifest, value);
		return null;
	} catch (error) {
		return error instanceof Error ? error.message : String(error);
	}
}

/** Fill manifest.summary from what the manifest holds (totals, scales, category names). */
export function finalizeManifestSummary(manifest: DesignSystemManifest): void {
	manifest.summary = {
		totalTokens:
			Object.keys(manifest.tokens.colors).length +
			Object.keys(manifest.tokens.spacing).length +
			Object.keys(manifest.tokens.typography).length +
			Object.keys(manifest.tokens.effects).length +
			Object.keys(manifest.tokens.other).length,
		totalComponents: Object.keys(manifest.components).length,
		totalComponentSets: Object.keys(manifest.componentSets).length,
		colorPalette: Object.keys(manifest.tokens.colors).slice(0, 10),
		spacingScale: Object.values(manifest.tokens.spacing)
			.map((t) => t.value)
			.filter((v): v is number => typeof v === 'number')
			.sort((a, b) => a - b)
			.slice(0, 10),
		typographyScale: Object.keys(manifest.tokens.typography).slice(0, 10),
		componentCategories: getCategories(manifest).map((c) => c.name),
	};
}

export interface ComponentInventory {
	/** Every component a designer can use, by name; a folder with many members is one "Folder/… (n)" line. */
	names: string[];
	/** Public components the names stand for (a collapsed folder counts all its members). */
	listed: number;
	/** Private ("." / "_") and archived or deprecated components, left out of names. */
	hidden: number;
	/** Public components beyond the cap, not in names. */
	more?: number;
}

/**
 * The whole component inventory in a form small enough for a summary: one name
 * per component set / standalone component, alphabetical. A folder with more
 * than `collapseOver` members (an icon set) becomes a single "Icon/… (312)"
 * line. Nothing is dropped without being counted.
 */
export function getComponentInventory(manifest: DesignSystemManifest, opts: { maxNames?: number; collapseOver?: number } = {}): ComponentInventory {
	const maxNames = opts.maxNames ?? 150;
	const collapseOver = opts.collapseOver ?? 12;
	const all = [...Object.values(manifest.componentSets), ...Object.values(manifest.components)].map((c) => c.name);
	const visible = all.filter((n) => !isPrivateOrRetiredName(n));
	const byFolder = new Map<string, string[]>();
	for (const name of visible) {
		const folder = name.includes('/') ? name.split('/')[0].trim() : '';
		byFolder.set(folder, [...(byFolder.get(folder) ?? []), name]);
	}
	const lines: Array<{ text: string; count: number }> = [];
	for (const [folder, names] of byFolder) {
		if (folder && names.length > collapseOver) lines.push({ text: `${folder}/… (${names.length})`, count: names.length });
		else for (const n of names) lines.push({ text: n, count: 1 });
	}
	lines.sort((a, b) => a.text.localeCompare(b.text));
	const shown = lines.slice(0, maxNames);
	const listed = shown.reduce((n, l) => n + l.count, 0);
	return {
		names: shown.map((l) => l.text),
		listed,
		hidden: all.length - visible.length,
		...(visible.length > listed ? { more: visible.length - listed } : {}),
	};
}

/**
 * The parts of the figma_get_design_system_summary response that describe the
 * system: every component by name, the categories (when names are organised in
 * folders), and the token counts.
 *
 * Categories used to be cut to the first 15 without saying so, and in a library
 * with flat names every component is its own "category": a 62-set library read
 * as "15 categories". They're now listed with their total, and left out when
 * they'd only repeat the component names.
 */
export function buildDesignSystemSummary(manifest: DesignSystemManifest, opts: { maxCategories?: number; maxNames?: number } = {}) {
	const maxCategories = opts.maxCategories ?? 40;
	const categories = getCategories(manifest);
	const inventory = getComponentInventory(manifest, { maxNames: opts.maxNames });
	// Folders carry information only when some folder holds more than one component.
	const foldered = categories.some((c) => c.componentCount + c.componentSetCount > 1);
	return {
		...(foldered ? { categories: categories.slice(0, maxCategories) } : {}),
		categoriesTotal: categories.length,
		...(foldered && categories.length > maxCategories
			? { categoriesNote: `Showing the ${maxCategories} largest of ${categories.length} categories; components.names lists every component.` }
			: {}),
		...(!foldered && categories.length > 0
			? { categoriesNote: 'Component names have no folders, so each component is its own category: see components.names.' }
			: {}),
		components: inventory,
		tokens: getTokenSummary(manifest),
	};
}

// ============================================================================
// HELPER FUNCTIONS
// ============================================================================

/**
 * Convert RGB color object to hex string
 */
export function rgbToHex(color: { r: number; g: number; b: number }): string {
	const toHex = (n: number) => Math.round(n * 255).toString(16).padStart(2, '0');
	return `#${toHex(color.r)}${toHex(color.g)}${toHex(color.b)}`.toUpperCase();
}

/**
 * Build a resolver from a raw variable value to the value Figma uses in each
 * collection's default mode: aliases are followed, and composed colors
 * ({ color, opacity } — opacity a percent, applied only to an opaque color) are
 * put together. Undefined when a link of the chain isn't among `variables`
 * (an alias to a library variable).
 */
export function makeFigmaValueResolver(
	variables: Array<{ id: string; variableCollectionId?: string; valuesByMode?: Record<string, any> }>,
	collections: Array<{ id: string; defaultModeId?: string }>,
): (value: any) => any {
	const byId = new Map(variables.map((v) => [v.id, v]));
	const defaultMode = new Map(collections.map((c) => [c.id, c.defaultModeId]));
	const valueOf = (id: string): any => {
		const v = byId.get(id);
		if (!v?.valuesByMode) return undefined;
		const mode = (v.variableCollectionId && defaultMode.get(v.variableCollectionId)) || Object.keys(v.valuesByMode)[0];
		return v.valuesByMode[mode];
	};
	const resolve = (value: any, depth: number): any => {
		if (depth > 20 || value === undefined || value === null) return undefined;
		if (typeof value === 'object' && value.type === 'VARIABLE_ALIAS') return resolve(valueOf(value.id), depth + 1);
		if (typeof value === 'object' && 'color' in value && 'opacity' in value && !('r' in value)) {
			const color = resolve(value.color, depth + 1);
			const opacity = resolve(value.opacity, depth + 1);
			if (!color || typeof color !== 'object' || !('r' in color) || typeof opacity !== 'number') return undefined;
			const a = color.a ?? 1;
			return { ...color, a: a < 1 ? a : Math.max(0, Math.min(1, opacity / 100)) };
		}
		return value;
	};
	return (value: any) => resolve(value, 0);
}

/** A resolved color value as the hex Figma renders (with alpha when not opaque). */
function colorValueToHex(resolved: any): string {
	if (resolved && typeof resolved === 'object' && 'r' in resolved) {
		const hex = rgbToHex(resolved);
		const a = resolved.a ?? 1;
		return a < 1 ? `${hex}${Math.round(a * 255).toString(16).padStart(2, '0').toUpperCase()}` : hex;
	}
	return figmaColorToHex(resolved);
}

/**
 * Build a resolver from a raw Figma color value to the hex Figma renders in
 * each collection's default mode. Follows aliases and composed colors.
 * Plain figmaColorToHex can't follow aliases, so an aliased color came out as
 * #000000.
 */
export function makeFigmaColorResolver(
	variables: Array<{ id: string; variableCollectionId?: string; valuesByMode?: Record<string, any> }>,
	collections: Array<{ id: string; defaultModeId?: string }>,
): (value: any) => string {
	const resolve = makeFigmaValueResolver(variables, collections);
	return (value: any) => colorValueToHex(resolve(value));
}

/**
 * Parse a Figma color value to hex
 */
export function figmaColorToHex(value: any): string {
	if (typeof value === 'string') return value;
	if (value && typeof value === 'object' && 'r' in value) {
		return rgbToHex(value);
	}
	return '#000000';
}

/**
 * Generate a human-readable summary of the manifest
 */
export function generateManifestSummary(manifest: DesignSystemManifest): string {
	const lines: string[] = [
		`# Design System Manifest`,
		``,
		`**File:** ${manifest.fileName || manifest.fileKey}`,
		`**Generated:** ${new Date(manifest.generatedAt).toISOString()}`,
		``,
		`## Summary`,
		`- **${manifest.summary.totalTokens}** design tokens`,
		`- **${manifest.summary.totalComponents}** components`,
		`- **${manifest.summary.totalComponentSets}** component sets`,
		``,
		`## Color Palette`,
		manifest.summary.colorPalette.slice(0, 10).map(c => `- ${c}`).join('\n'),
		``,
		`## Spacing Scale`,
		`${manifest.summary.spacingScale.join('px, ')}px`,
		``,
		`## Typography`,
		manifest.summary.typographyScale.slice(0, 10).map(t => `- ${t}`).join('\n'),
		``,
		`## Component Categories`,
		manifest.summary.componentCategories.map(c => `- ${c}`).join('\n'),
	];

	return lines.join('\n');
}

/**
 * Create an empty manifest template
 */
export function createEmptyManifest(fileKey: string): DesignSystemManifest {
	return {
		version: '1.0.0',
		generatedAt: Date.now(),
		fileKey,
		collections: [],
		tokens: {
			colors: {},
			spacing: {},
			typography: {},
			effects: {},
			other: {},
		},
		components: {},
		componentSets: {},
		patterns: {},
		rules: [],
		summary: {
			totalTokens: 0,
			totalComponents: 0,
			totalComponentSets: 0,
			colorPalette: [],
			spacingScale: [],
			typographyScale: [],
			componentCategories: [],
		},
	};
}
