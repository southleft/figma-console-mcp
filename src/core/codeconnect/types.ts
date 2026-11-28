/**
 * Shared Code Connect types (spec §4.1).
 *
 * Every module under `codeconnect/` speaks these shapes so the static scanner,
 * the mapper, the emitters, the renderer and the CLI wrapper agree on one model
 * of a Code Connect doc. Repo paths in these types are always repo-relative
 * POSIX strings: results stay portable and never reveal the absolute layout of
 * the user's disk.
 */

export type FigmaPropType =
	| "VARIANT"
	| "BOOLEAN"
	| "TEXT"
	| "INSTANCE_SWAP"
	| "SLOT";
export type DrivenField =
	| "visible"
	| "characters"
	| "mainComponent"
	| "slotContentId";

export interface FigmaProp {
	/** As in componentPropertyDefinitions, e.g. "Show Icon#12:3". */
	name: string;
	/** "#id" stripped; the name templates use. */
	base: string;
	type: FigmaPropType;
	defaultValue: string | boolean;
	/** VARIANT only. */
	options?: string[];
	preferredValues?: Array<{ type: "COMPONENT" | "COMPONENT_SET"; key: string }>;
	description?: string;
	drives?: Array<{
		field: DrivenField;
		layerPath: string[];
		layerType: string;
	}>;
	/** Prop of an exposed nested instance surfaced on this component. */
	via?: { layer: string; path: string[] };
}

export interface FigmaDescendant {
	/** Layer names from the sample variant root (exclusive). */
	path: string[];
	name: string;
	depth: number;
	type: "INSTANCE" | "TEXT" | "SLOT" | "FRAME" | "GROUP" | "OTHER";
	/** Base prop names per driven field. */
	boundTo?: Partial<Record<DrivenField, string>>;
	mainComponent?: {
		id: string;
		name: string;
		key: string;
		remote: boolean;
		setId?: string;
		setName?: string;
		setKey?: string;
	};
	isExposedInstance?: boolean;
	/** TEXT only, at most 80 characters. */
	characters?: string;
	exposedProps?: FigmaProp[];
}

export interface FigmaComponentContext {
	/** Library file key (the file a `// url=` points at). */
	fileKey: string | null;
	fileName?: string;
	/** COMPONENT_SET or top-level COMPONENT id in the library file. */
	nodeId: string;
	type: "COMPONENT" | "COMPONENT_SET";
	name: string;
	key: string;
	description?: string;
	remote: boolean;
	publishStatus: "UNPUBLISHED" | "CURRENT" | "CHANGED" | "unknown";
	properties: FigmaProp[];
	variantCount: number;
	defaultVariant?: { id: string; name: string; values: Record<string, string> };
	/** BFS order, capped at LIMITS.contextMaxDescendants. */
	descendants: FigmaDescendant[];
	descendantsTruncated: boolean;
	/** Unique layer names across all variants, capped at LIMITS.contextMaxLayerNames. */
	layerNames: string[];
	/** The layer-name walk hit a cap, so a name missing from layerNames may still exist. */
	layerNamesTruncated?: boolean;
	resolvedFrom: "set" | "component" | "variant" | "instance";
	source: "bridge" | "rest";
	partial?: string;
}

export interface CodePropModel {
	name: string;
	kind: "enum" | "boolean" | "string" | "number" | "node" | "other";
	values?: string[];
	default?: string | number | boolean;
	/** Web components: the HTML attribute name. */
	attribute?: string;
	typeText: string;
}

export interface CodeModel {
	framework: "react" | "web-components" | "other";
	/** JSX identifier or class name. */
	componentName: string;
	tagName?: string;
	exportKind: "named" | "default" | "unknown";
	acceptsChildren: boolean;
	props: CodePropModel[];
	/** CEM slot names ("" = default slot). */
	slots: string[];
	/** "button" | "input" | … from ComponentProps<"x"> / XHTMLAttributes. */
	nativeElement?: string;
	/** React-cased boolean props valid for nativeElement, plus "aria-invalid" when nativeElement is set. */
	nativeProps: string[];
	/** Repo-relative POSIX. */
	sourcePath?: string;
	importFrom?: string;
	importSource?: "explicit" | "config" | "package" | "relative" | "none";
	confidence: "high" | "medium" | "low";
	discoveredBy?:
		| "explicit"
		| "existing-doc"
		| "exact"
		| "normalized"
		| "concept"
		| "cem";
}

export type DocFormat =
	| "template"
	| "batch"
	| "react-parser"
	| "html-parser"
	| "swift"
	| "compose";

export interface PropRef {
	method:
		| "getString"
		| "getBoolean"
		| "getEnum"
		| "getInstanceSwap"
		| "getSlot"
		| "getPropertyValue"
		| "enum"
		| "boolean"
		| "string"
		| "instance"
		| "slot";
	prop: string;
	mapKeys?: string[];
	/**
	 * Every map value is `true`, `false` or `undefined` (a state flag such as
	 * `getEnum('State', { Disabled: true })`): options left out give undefined
	 * on purpose, so lint doesn't call them missing.
	 */
	flagMap?: boolean;
	/** findInstance('Layer').getX(...) → "Layer"; "?" when the receiver can't be resolved statically. */
	via?: string;
	line: number;
}

export interface LayerRef {
	method: "findInstance" | "findText" | "children" | "nestedProps";
	layer: string;
	line: number;
	traverseInstances?: boolean;
}

export interface LintIssue {
	severity: "error" | "warning" | "info";
	/** Only doc-scope errors can block a real publish. */
	scope: "doc" | "config";
	/** §4.16 code, e.g. "E_MISSING_URL". */
	code: string;
	message: string;
	file?: string;
	config?: string;
	line?: number;
	nodeId?: string;
	component?: string;
	fix?: string;
}

export interface CodeConnectDoc {
	/** Repo-relative POSIX (or the inline path). */
	file: string;
	/** Repo-relative path of the figma.config.json that matched it; null when defaults applied. */
	config: string | null;
	format: DocFormat;
	/** After documentUrlSubstitutions. Empty when the file has no usable url. */
	url: string;
	fileKey: string | null;
	/** Colon form, e.g. "42:100". */
	nodeId: string | null;
	component?: string;
	source?: string;
	id?: string;
	imports: string[];
	nestable?: boolean;
	/** Effective label (§4.4). */
	label: string;
	/** Legacy `variant: {…}` restriction. */
	variantRestriction?: Record<string, string>;
	refs: PropRef[];
	layerRefs: LayerRef[];
	/** Accessor calls whose property name is computed at runtime. */
	dynamicRefs: number;
	/** Template source (templates and batch only). */
	template?: string;
	issues: LintIssue[];
	line: number;
}

export interface Approximation {
	kind:
		| "slot-placeholder"
		| "expanded-slot"
		| "unconnected-nested"
		| "raw-interpolation"
		| "missing-capture"
		| "nested-content"
		| "preview-default-used";
	note: string;
}

/**
 * One instance as the map script (or the REST map provider) captured it, or a
 * virtual instance built from a component's defaults. The static renderer reads
 * property values, nested instances, texts and slots from this shape only, so
 * it never needs Figma access.
 */
export interface CapturedInstance {
	id: string;
	name: string;
	/** Root captures: layer names from the mapped root to the parent. Nested: names between the parent instance and this one (both exclusive). */
	path: string[];
	visible: boolean;
	kind: "instance" | "component";
	main: {
		id: string;
		name: string;
		key: string;
		remote: boolean;
		set: { id: string; name: string; key: string } | null;
	} | null;
	/** Keyed by base property name. INSTANCE_SWAP values are the swapped component's node id. */
	props: Record<string, { type: FigmaPropType; value: string | boolean }>;
	/** This layer's own componentPropertyReferences in its parent, as base names. */
	refs: Partial<Record<DrivenField, string>>;
	nested: CapturedInstance[];
	texts: Array<{ name: string; path: string[]; characters: string }>;
	slots: Array<{ name: string; prop: string; children: CapturedInstance[] }>;
	/** Set when a cap or the REST depth limit cut this capture short. */
	truncated?: boolean;
}

/** A file passed by value (Cloud Mode, or Code Connect without a repo). */
export interface InlineFile {
	/** Repo-relative path, e.g. "src/figma/Button.figma.ts". */
	path: string;
	content: string;
}

/**
 * A located `@figma/code-connect` package (spec §5.1).
 *
 * Declared here rather than in cli.ts so the run planner can depend on the shape
 * without importing the module that spawns processes.
 */
export interface CliInfo {
	packageDir: string;
	/** Repo-relative POSIX path of the package folder. */
	packageRel: string;
	cliJs: string;
	version: string;
	major: number;
	minor: number;
	patch: number;
	cliId: string;
	/** ≥ 1.4.2 */
	supportsTemplates: boolean;
	/** major === 1 */
	parsersAllowed: boolean;
	/** `figma-types-no-require.d.ts` is in the package (1.4.9+): the only types file generated files reference. */
	hasNoRequireTypes: boolean;
	/**
	 * `figma-types.d.ts` is in the package (1.4.3+). Never referenced: its global
	 * `require` declaration overrides Node's and breaks `require.resolve` typing
	 * across the whole project. Recorded so the upgrade warning can say why.
	 */
	hasRequireTypes: boolean;
}
