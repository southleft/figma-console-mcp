/**
 * figma_get_code_connect_map (spec §6.2): instances in a frame or the
 * selection → the code component each maps to through the repo's Code Connect
 * files, with a snippet rendered statically from that instance's own values.
 *
 * The source of truth is the repo (or the files passed in): mappings published
 * from elsewhere or made in Figma's UI can't be read through public APIs, and
 * the result says so. Snippets come from the non-executing renderer, so a
 * template is never run; anything not exact is listed as an approximation.
 */

import { inferLanguageForLabel, type LoadedConfig } from "./config.js";
import {
	bridgeKeyLookup,
	type BridgeConnector,
	type CcFigmaApi,
	type FigmaSource,
	getMapCaptures,
} from "./figma-context.js";
import { LIMITS } from "./limits.js";
import { renderTemplate } from "./render.js";
import { type LibraryResolution, type MainRef, resolveLibraryLocations } from "./resolve-library.js";
import {
	buildIndex,
	type CodeConnectToolDeps,
	configFor,
	configLabel,
	docsRequired,
	jsonBytes,
	openPorts,
	pickSource,
	type Ports,
	readInsideRoot,
	throwIfAborted,
} from "./tool-env.js";
import type { Approximation, CapturedInstance, CodeConnectDoc, InlineFile } from "./types.js";

export interface MapArgs {
	nodeId?: string;
	figmaUrl?: string;
	fileKey?: string;
	figmaSource?: FigmaSource;
	repoRoot?: string;
	configs?: "auto" | string[];
	files?: InlineFile[];
	label?: string;
	includeNested?: boolean;
	expandSlots?: boolean;
	maxInstances?: number;
}

type RenderStatus = "rendered" | "approximate" | "unsupported" | "unsupported-format" | "error";

interface CodeConnectInfo {
	componentName?: string;
	source?: string;
	label: string;
	file: string;
	templateId?: string;
	format: string;
	snippet?: string;
	imports: string[];
	renderStatus: RenderStatus;
	approximations?: Approximation[];
	renderNotes?: string[];
	template?: string;
	otherLabels?: string[];
}

interface MapInstance {
	nodeId: string;
	name: string;
	path: string[];
	kind: "instance" | "component";
	component: {
		name: string;
		setName?: string;
		key: string;
		remote: boolean;
		library?: { fileKey: string; nodeId: string; by: string };
	};
	properties?: Record<string, string | boolean>;
	codeConnect: CodeConnectInfo | null;
	unresolved?: string;
	foundInside?: Array<{ nodeId: string; name: string; componentName?: string; snippet?: string }>;
}

export interface MapResponse {
	file: { key: string | null; name: string };
	source: "bridge" | "rest";
	instances: MapInstance[];
	unmapped: Array<{ component: string; key: string; count: number; nodeIds: string[] }>;
	docsIndexed: number;
	labels: string[];
	configs: string[];
	truncated: boolean;
	notes: string[];
}

export const READ_BACK_NOTE =
	"Mappings come from your repo's Code Connect files only: Code Connect published from another repo or created in Figma's UI can't be read through Figma's public APIs.";

const TEMPLATE_SOURCE_CAP = 32 * 1024;
const FOUND_INSIDE_CAP = 20;

type Main = NonNullable<CapturedInstance["main"]>;

export function mainKey(m: Main): string {
	return m.remote && m.key ? `k:${m.key}` : `i:${m.id}`;
}

/** Every capture: top level, nested and slot children, depth first. */
export function walk(captures: CapturedInstance[], visit: (c: CapturedInstance) => void): void {
	const stack = [...captures].reverse();
	while (stack.length) {
		const c = stack.pop() as CapturedInstance;
		visit(c);
		const kids = [...c.nested, ...c.slots.flatMap((s) => s.children)];
		for (let i = kids.length - 1; i >= 0; i--) stack.push(kids[i]);
	}
}

export async function runMap(deps: CodeConnectToolDeps, args: MapArgs, signal?: AbortSignal): Promise<MapResponse> {
	const notes: string[] = [READ_BACK_NOTE];
	const source = pickSource(deps, args, notes);
	if (source.kind === "none") {
		throw docsRequired(deps);
	}
	const ports = await openPorts(deps, source);
	const { configs, configsTruncated, index } = await buildIndex(ports, args.configs ?? "auto");
	if (configsTruncated) notes.push(`Only the first ${LIMITS.configsIndexed} figma.config.json files were indexed.`);
	if (index.truncated) notes.push("The repo walk hit a size cap; some Code Connect files weren't indexed.");
	throwIfAborted(signal);

	const captures = await getMapCaptures(deps, {
		...(args.nodeId ? { nodeIds: [args.nodeId] } : {}),
		...(args.fileKey ? { fileKey: args.fileKey } : {}),
		...(args.figmaUrl ? { figmaUrl: args.figmaUrl } : {}),
		...(args.figmaSource ? { figmaSource: args.figmaSource } : {}),
		maxInstances: args.maxInstances ?? LIMITS.mapDefaultInstances,
		includeNested: args.includeNested ?? false,
		...(signal ? { signal } : {}),
	});
	notes.push(...captures.notes);
	throwIfAborted(signal);

	const locations = await resolveMains(deps, captures.instances, captures.fileKey, index.docs, signal);
	throwIfAborted(signal);

	const preferredLabel = args.label ?? configs.find((c) => c.effective.label)?.effective.label ?? undefined;
	const chooser = new DocChooser(index.byNode, preferredLabel, args.label !== undefined);
	/** With `label`: only docs published under that label (nested lookups inside a doc of that label). */
	const docForMain: DocForMain = (main, capture, label) => {
		if (!main) return null;
		const loc = locations.get(mainKey(main));
		if (!loc || "unresolved" in loc) return null;
		const key = `${loc.fileKey}:${loc.nodeId}`;
		return label === undefined ? chooser.choose(key, capture) : chooser.chooseIn(key, label, capture);
	};

	const renderer = new Renderer(ports, configs, docForMain, args.expandSlots === true);
	const instances: MapInstance[] = [];
	for (const c of captures.instances) {
		throwIfAborted(signal);
		const main = c.main;
		const loc = main ? locations.get(mainKey(main)) : undefined;
		const inst: MapInstance = {
			nodeId: c.id,
			name: c.name,
			path: c.path,
			kind: c.kind,
			component: {
				name: main?.name ?? c.name,
				...(main?.set ? { setName: main.set.name } : {}),
				key: main?.key ?? "",
				remote: main?.remote ?? false,
				...(loc && !("unresolved" in loc) ? { library: { fileKey: loc.fileKey, nodeId: loc.nodeId, by: loc.by } } : {}),
			},
			properties: Object.fromEntries(Object.entries(c.props).map(([k, v]) => [k, v.value])),
			codeConnect: null,
		};
		if (!main) inst.unresolved = "This instance has no main component (it may have been deleted).";
		else if (loc && "unresolved" in loc) inst.unresolved = loc.unresolved;
		const chosen = docForMain(main, c);
		if (chosen) {
			inst.codeConnect = await renderer.render(chosen.doc, c);
			if (chosen.otherLabels.length) inst.codeConnect.otherLabels = chosen.otherLabels;
			if (chosen.note) inst.codeConnect.renderNotes = [...(inst.codeConnect.renderNotes ?? []), chosen.note];
		} else {
			const inside = await foundInside(c, docForMain, renderer);
			if (inside.length) inst.foundInside = inside;
		}
		instances.push(inst);
	}

	const unmapped = new Map<string, { component: string; key: string; count: number; nodeIds: string[] }>();
	// With includeNested an instance is captured at the top level and inside its parent: count it once.
	const counted = new Set<string>();
	const addUnmapped = (c: CapturedInstance) => {
		if (!c.main || counted.has(c.id)) return;
		counted.add(c.id);
		const key = c.main.set?.key || c.main.key || c.main.id;
		const entry = unmapped.get(key) ?? { component: c.main.set?.name ?? c.main.name ?? c.name, key, count: 0, nodeIds: [] };
		entry.count++;
		if (entry.nodeIds.length < 5) entry.nodeIds.push(c.id);
		unmapped.set(key, entry);
	};
	// What the agent would have to build from the design: visible unmapped
	// instances and what's inside them. A mapped instance's own layers are its
	// template's business (only its slot contents are instance-specific), and
	// hidden layers aren't shown at all.
	const stack = [...captures.instances].reverse();
	while (stack.length) {
		const c = stack.pop() as CapturedInstance;
		if (c.visible === false) continue;
		const mapped = c.main ? docForMain(c.main, c) : null;
		if (!mapped) addUnmapped(c);
		const kids = mapped ? c.slots.flatMap((sl) => sl.children) : [...c.nested, ...c.slots.flatMap((sl) => sl.children)];
		for (let i = kids.length - 1; i >= 0; i--) stack.push(kids[i]);
	}
	// Plus every nested instance a rendered snippet shows as an "Unmapped" placeholder.
	for (const c of renderer.unmappedCaptures) addUnmapped(c);
	if (unmapped.size) {
		notes.push("Components under unmapped have no Code Connect in this repo: don't invent code components for them; build them from the design or ask.");
	}
	if (index.docs.length === 0) notes.push("No Code Connect files were found in the repo or files given.");

	const response: MapResponse = {
		file: { key: captures.fileKey, name: captures.fileName },
		source: captures.source,
		instances,
		unmapped: [...unmapped.values()].sort((a, b) => b.count - a.count || (a.component < b.component ? -1 : 1)),
		docsIndexed: index.docs.length,
		labels: [...new Set(index.docs.map((d) => d.label))].sort(),
		configs: configs.map(configLabel),
		truncated: captures.truncated || index.truncated,
		notes,
	};
	return trimMap(response);
}

// ---------------------------------------------------------------------------
// Library locations of every main component, in one batch (also used by the
// preview tool, which needs the same capture → doc resolution)
// ---------------------------------------------------------------------------

export async function resolveMains(
	deps: CodeConnectToolDeps,
	captures: CapturedInstance[],
	fileKey: string | null,
	docs: CodeConnectDoc[],
	signal?: AbortSignal,
): Promise<Map<string, LibraryResolution>> {
	const out = new Map<string, LibraryResolution>();
	const remote: MainRef[] = [];
	const seen = new Set<string>();
	walk(captures, (c) => {
		const m = c.main;
		if (!m) return;
		const k = mainKey(m);
		if (seen.has(k)) return;
		seen.add(k);
		if (!m.remote) {
			out.set(
				k,
				fileKey
					? { fileKey, nodeId: m.set?.id ?? m.id, by: "same-file" }
					: { unresolved: "The open file's key isn't available, so its components can't be matched to Code Connect files." },
			);
		} else if (!m.key) {
			out.set(k, { unresolved: `Library component '${(m.set?.name ?? m.name).slice(0, 120)}' has no key.` });
		} else {
			remote.push({ key: m.key, id: m.id, remote: true, name: m.set?.name ?? m.name, set: m.set ? { id: m.set.id, ...(m.set.key ? { key: m.set.key } : {}) } : null });
		}
	});
	// With no Code Connect files nothing can match, so skip the library lookups.
	if (!remote.length || !docs.length) return out;
	let connector: BridgeConnector | null = null;
	let api: CcFigmaApi | null = null;
	try {
		connector = deps.getDesktopConnector ? await deps.getDesktopConnector() : null;
	} catch {
		connector = null;
	}
	try {
		api = deps.getFigmaAPI ? await deps.getFigmaAPI() : null;
	} catch {
		api = null;
	}
	const resolved = await resolveLibraryLocations(remote, {
		activeFileKey: fileKey,
		...(connector ? { keyLookup: (fk: string, keys: string[]) => bridgeKeyLookup(connector as BridgeConnector, fk, keys) } : {}),
		...(deps.getConnectedFiles ? { connectedFiles: deps.getConnectedFiles() } : {}),
		docFileKeys: new Set(docs.map((d) => d.fileKey).filter((k): k is string => !!k)),
		api,
		...(signal ? { signal } : {}),
	});
	for (const m of remote) out.set(`k:${m.key}`, resolved.get(m.key) ?? { unresolved: `Library component '${m.name ?? m.key}' can't be matched.` });
	return out;
}

// ---------------------------------------------------------------------------
// Choosing a doc: label → preferred label → first; variant restrictions
// ---------------------------------------------------------------------------

export interface Chosen {
	doc: CodeConnectDoc;
	otherLabels: string[];
	note?: string;
}

type DocForMain = (main: CapturedInstance["main"], capture?: CapturedInstance, label?: string) => Chosen | null;

export class DocChooser {
	constructor(
		private readonly byNode: Map<string, CodeConnectDoc[]>,
		private readonly preferred: string | undefined,
		private readonly explicit: boolean,
	) {}

	choose(nodeKey: string, capture?: CapturedInstance): Chosen | null {
		const docs = this.byNode.get(nodeKey) ?? [];
		if (!docs.length) return null;
		const label = this.preferred && docs.some((d) => d.label === this.preferred) ? this.preferred : docs[0].label;
		const same = docs.filter((d) => d.label === label);
		const doc = capture ? bestForVariant(same, capture) : same[0];
		const otherLabels = [...new Set(docs.map((d) => d.label).filter((l) => l !== label))].sort();
		const chosen: Chosen = { doc, otherLabels };
		if (this.explicit && this.preferred && label !== this.preferred) {
			chosen.note = `No Code Connect with label ${this.preferred} for this component; showing ${label}.`;
		}
		return chosen;
	}

	/**
	 * Only docs with exactly this label. Dev Mode resolves nested instances
	 * within the parent's label: a child connected only under another label
	 * has no Code Connect there.
	 */
	chooseIn(nodeKey: string, label: string, capture?: CapturedInstance): Chosen | null {
		const same = (this.byNode.get(nodeKey) ?? []).filter((d) => d.label === label);
		if (!same.length) return null;
		return { doc: capture ? bestForVariant(same, capture) : same[0], otherLabels: [] };
	}

	/** Labels a node has Code Connect under. */
	labelsOf(nodeKey: string): string[] {
		return [...new Set((this.byNode.get(nodeKey) ?? []).map((d) => d.label))].sort();
	}
}

/** Legacy docs may be restricted to variant values; prefer one whose restriction matches. */
function bestForVariant(docs: CodeConnectDoc[], capture: CapturedInstance): CodeConnectDoc {
	const matches = (d: CodeConnectDoc) =>
		!!d.variantRestriction && Object.entries(d.variantRestriction).every(([k, v]) => capture.props[k]?.value === v);
	return docs.find(matches) ?? docs.find((d) => !d.variantRestriction) ?? docs[0];
}

// ---------------------------------------------------------------------------
// Rendering
// ---------------------------------------------------------------------------

class Renderer {
	private readonly sources = new Map<string, string | null>();
	/** Nested captures rendered as "Unmapped" placeholders, across every render. */
	readonly unmappedCaptures: CapturedInstance[] = [];
	private readonly unmappedIds = new Set<string>();

	constructor(
		private readonly ports: Ports,
		private readonly configs: LoadedConfig[],
		private readonly docForMain: DocForMain,
		private readonly expandSlots: boolean,
	) {}

	async render(doc: CodeConnectDoc, capture: CapturedInstance): Promise<CodeConnectInfo> {
		const info: CodeConnectInfo = {
			...(doc.component ? { componentName: doc.component } : {}),
			...(doc.source ? { source: doc.source } : {}),
			label: doc.label,
			file: doc.file,
			...(doc.id ? { templateId: doc.id } : {}),
			format: doc.format,
			imports: [...doc.imports],
			renderStatus: "unsupported-format",
		};
		if (doc.format !== "template" && doc.format !== "batch") {
			const src = await this.fileSource(doc.file);
			if (src !== null) info.template = src;
			info.renderNotes = [`${doc.format} Code Connect files aren't rendered statically; the file source is returned instead.`];
			return info;
		}
		const cfg = configFor(this.configs, doc.config);
		const language = cfg?.effective.language ?? inferLanguageForLabel(doc.label);
		// Nested lookups stay within this doc's label, at every depth (the
		// children's docs share it), so one snippet never mixes frameworks.
		const otherLabelOnly = new Set<string>();
		const r = renderTemplate(doc, capture, {
			resolveDoc: (main) => {
				const hit = this.docForMain(main, undefined, doc.label)?.doc ?? null;
				if (!hit) {
					const other = this.docForMain(main);
					if (other) otherLabelOnly.add(`${main?.set?.name || main?.name || "A nested component"} has Code Connect only under ${[other.doc.label, ...other.otherLabels].filter((l) => l !== doc.label).join(", ")}, not ${doc.label}.`);
				}
				return hit;
			},
			language,
			expandSlots: this.expandSlots,
		});
		for (const c of r.unmappedCaptures) {
			if (this.unmappedIds.has(c.id)) continue;
			this.unmappedIds.add(c.id);
			this.unmappedCaptures.push(c);
		}
		info.imports = r.imports;
		const notes = [...r.notes, ...otherLabelOnly];
		if (notes.length) info.renderNotes = notes.slice(0, 20);
		if (r.status === "rendered") {
			info.snippet = r.code ?? "";
			info.renderStatus = r.approximations.length ? "approximate" : "rendered";
			if (r.approximations.length) info.approximations = r.approximations;
			return info;
		}
		info.renderStatus = r.status;
		if (r.unsupportedAt) {
			info.renderNotes = [...(info.renderNotes ?? []), `Not rendered statically: ${r.unsupportedAt.construct} (line ${r.unsupportedAt.line}).`];
		}
		if (doc.template !== undefined) info.template = doc.template.slice(0, TEMPLATE_SOURCE_CAP);
		return info;
	}

	private async fileSource(rel: string): Promise<string | null> {
		if (this.sources.has(rel)) return this.sources.get(rel) ?? null;
		const text = (await readInsideRoot(this.ports, rel, LIMITS.walkFileBytes))?.slice(0, TEMPLATE_SOURCE_CAP) ?? null;
		this.sources.set(rel, text);
		return text;
	}
}

/** Connected instances inside an unmapped one (nested captures and slot children), breadth first. */
async function foundInside(
	root: CapturedInstance,
	docForMain: DocForMain,
	renderer: Renderer,
): Promise<NonNullable<MapInstance["foundInside"]>> {
	const out: NonNullable<MapInstance["foundInside"]> = [];
	const queue = [...root.nested, ...root.slots.flatMap((s) => s.children)];
	while (queue.length && out.length < FOUND_INSIDE_CAP) {
		const c = queue.shift() as CapturedInstance;
		const chosen = docForMain(c.main, c);
		if (!chosen) {
			queue.push(...c.nested, ...c.slots.flatMap((s) => s.children));
			continue;
		}
		const info = await renderer.render(chosen.doc, c);
		out.push({
			nodeId: c.id,
			name: c.name,
			...(chosen.doc.component ? { componentName: chosen.doc.component } : {}),
			...(info.snippet !== undefined ? { snippet: info.snippet } : {}),
		});
	}
	return out;
}

// ---------------------------------------------------------------------------
// Size
// ---------------------------------------------------------------------------

/** Spec §6.2 trimming order: template sources, then properties, then instances beyond 50. */
function trimMap(r: MapResponse): MapResponse {
	const over = (limit: number) => jsonBytes(r) > limit;
	if (!over(LIMITS.responseIdealBytes)) return r;
	for (const i of r.instances) if (i.codeConnect) delete i.codeConnect.template;
	r.truncated = true;
	if (!over(LIMITS.responseIdealBytes)) return r;
	for (const i of r.instances) delete i.properties;
	if (!over(LIMITS.responseIdealBytes)) return r;
	if (r.instances.length > 50) {
		const dropped = r.instances.length - 50;
		r.instances = r.instances.slice(0, 50);
		r.notes.push(`${dropped} more instance${dropped === 1 ? "" : "s"} not shown; pass a smaller frame as nodeId.`);
	}
	if (!over(LIMITS.responseHardBytes)) return r;
	for (const i of r.instances) {
		if (i.codeConnect) {
			delete i.codeConnect.renderNotes;
			delete i.codeConnect.approximations;
		}
		for (const f of i.foundInside ?? []) delete f.snippet;
	}
	if (!over(LIMITS.responseHardBytes)) return r;
	r.instances = r.instances.slice(0, 10);
	r.unmapped = r.unmapped.slice(0, 50);
	return r;
}
