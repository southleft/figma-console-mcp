/**
 * Design-system adherence: generate with the system, never invent.
 *
 *   figma_resolve_components — BEFORE building: map each needed UI element to a
 *     real component, or flag it as a gap. Possible matches and gaps go to the
 *     PERSON (elicitation) when the client supports it — the agent doesn't get
 *     to improvise a substitute.
 *   figma_audit_adherence — AFTER building: deterministic, scored report of a
 *     composition: component instances vs. hand-built imitations, token-bound
 *     vs. hardcoded styling, declared gaps. Built to be the evidence a separate
 *     grader agent judges from.
 */
import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/server";
import { createChildLogger } from "./logger.js";
import { confirmStep, fingerprint } from "./confirm.js";
import {
	type Candidate,
	type CatalogEntry,
	POSSIBLE_THRESHOLD,
	type NeedResolution,
	componentsNamedLike,
	pairLibraries,
	pickDefaultVariant,
	resolveNeeds,
	tokenize,
} from "./adherence/matching.js";
import { GAP_PREFIX, UI_VOCABULARY, buildAuditCode } from "./adherence/audit-code.js";
import { type ComponentAnatomy, type PartCheck, anatomyCode, checkParts } from "./adherence/parts.js";
import { extractFileKey } from "./figma-api.js";
import { auditCode, type CodeSource, componentNamesFromFiles, scoreCodeAudit, tokenNamesFrom } from "./adherence/code-audit.js";
import { type CodeComponent, type ComponentDecisions, compareComponentProps, decisionsFromContracts, indexCem } from "./adherence/props-parity.js";
import { reactComponentFromSource } from "./adherence/react-props.js";

const logger = createChildLogger({ component: "adherence-tools" });

export interface AdherenceToolDeps {
	/** Local mode: read files from disk (absent in Cloud Mode — pass `sources`). */
	readFile?: (path: string) => Promise<string>;
	/** Local mode: list a directory's file names. */
	listDir?: (path: string) => Promise<string[]>;
	getDesktopConnector: () => Promise<any>;
	/** Components defined in the active file (local design system), if any. */
	getLocalCatalog?: () => Promise<CatalogEntry[]>;
	/** REST access for published libraries (needs a token). */
	getFigmaAPI?: () => Promise<any>;
}

const text = (data: unknown, isError = false) => ({
	content: [{ type: "text" as const, text: JSON.stringify(data) }],
	...(isError ? { isError: true } : {}),
});

/** Components + component sets of a published library, as catalog entries. */
export async function loadLibraryCatalog(api: any, fileKey: string): Promise<{ entries: CatalogEntry[]; variantKeys: Set<string> }> {
	const [comps, sets] = await Promise.all([api.getComponents(fileKey), api.getComponentSets(fileKey)]);
	const rawComponents: any[] = comps?.meta?.components ?? [];
	const rawSets: any[] = sets?.meta?.component_sets ?? [];
	const variantKeys = new Set<string>();
	const bySet = new Map<string, any[]>();
	for (const c of rawComponents) {
		if (c.key) variantKeys.add(c.key);
		const setId = c.containing_frame?.containingComponentSet?.nodeId ?? c.component_set_id;
		if (setId) bySet.set(setId, [...(bySet.get(setId) ?? []), c]);
	}
	const entries: CatalogEntry[] = [];
	for (const s of rawSets) {
		const axes = new Map<string, Set<string>>();
		for (const v of bySet.get(s.node_id) ?? []) {
			for (const part of String(v.name).split(",")) {
				const [k, val] = part.split("=").map((x: string) => x?.trim());
				if (k && val) axes.set(k, (axes.get(k) ?? new Set()).add(val));
			}
		}
		variantKeys.add(s.key);
		const dv = pickDefaultVariant<any>(bySet.get(s.node_id) ?? []);
		entries.push({
			...(dv ? { defaultVariant: { name: dv.name, key: dv.key, nodeId: dv.node_id } } : {}),
			name: s.name,
			key: s.key,
			nodeId: s.node_id,
			type: "COMPONENT_SET",
			description: s.description || undefined,
			variantAxes: [...axes].map(([name, values]) => ({ name, values: [...values] })),
			source: fileKey,
		});
	}
	for (const c of rawComponents) {
		const inSet = c.containing_frame?.containingComponentSet || c.component_set_id;
		if (inSet) continue;
		entries.push({ name: c.name, key: c.key, nodeId: c.node_id, type: "COMPONENT", description: c.description || undefined, source: fileKey });
	}
	return { entries, variantKeys };
}

function libraryKeysFrom(args: { libraryFileKeys?: string[]; libraryFileUrls?: string[] }): string[] {
	const keys = [...(args.libraryFileKeys ?? [])];
	for (const u of args.libraryFileUrls ?? []) {
		const k = extractFileKey(u);
		if (k) keys.push(k);
	}
	return [...new Set(keys)];
}

/**
 * The catalog of the open file, from the cached design-system manifest (Local
 * Mode). Properties are passed on, named as pluginCatalog names them (no "#id"
 * suffix): without them a requested part could never be found in a property.
 */
export function manifestCatalog(manifest: { componentSets?: Record<string, any>; components?: Record<string, any> }): CatalogEntry[] {
	const propertiesOf = (c: any): Pick<CatalogEntry, "properties"> =>
		c.properties?.length ? { properties: c.properties.map((p: any) => ({ name: String(p.name).split("#")[0], type: p.type })) } : {};
	const entries: CatalogEntry[] = [];
	for (const set of Object.values<any>(manifest.componentSets ?? {})) {
		const dv = pickDefaultVariant<any>(set.variants ?? []);
		entries.push({
			name: set.name,
			key: set.key,
			nodeId: set.nodeId,
			type: "COMPONENT_SET",
			description: set.description,
			variantAxes: (set.variantAxes ?? []).map((a: any) => ({ name: a.name, values: a.values ?? [] })),
			...propertiesOf(set),
			...(dv ? { defaultVariant: { name: dv.name, key: dv.key, nodeId: dv.nodeId } } : {}),
			source: "local",
		});
	}
	for (const c of Object.values<any>(manifest.components ?? {})) {
		entries.push({ name: c.name, key: c.key, nodeId: c.nodeId, type: "COMPONENT", description: c.description, ...propertiesOf(c), source: "local" });
	}
	return entries;
}

/**
 * Components defined in the connected file, read through the plugin. Used when
 * no cached design-system manifest is available (Cloud Mode).
 */
export async function pluginCatalog(connector: any, fileKey?: string): Promise<CatalogEntry[]> {
	const code = `await figma.loadAllPagesAsync();
const out = [];
for (const n of figma.root.findAllWithCriteria({ types: ["COMPONENT_SET", "COMPONENT"] })) {
  if (out.length >= 5000) break;
  if (n.type === "COMPONENT" && n.parent && n.parent.type === "COMPONENT_SET") continue;
  let axes = [], props = [];
  try {
    const defs = n.componentPropertyDefinitions || {};
    axes = Object.entries(defs).filter(([, d]) => d.type === "VARIANT").map(([k, d]) => ({ name: k.split("#")[0], values: d.variantOptions || [] }));
    props = Object.entries(defs).filter(([, d]) => d.type !== "VARIANT").map(([k, d]) => ({ name: k.split("#")[0], type: d.type }));
  } catch (e) {}
  let dv;
  try { if (n.type === "COMPONENT_SET" && n.defaultVariant) dv = { name: n.defaultVariant.name, key: n.defaultVariant.key, nodeId: n.defaultVariant.id }; } catch (e) {}
  // Icon-like: small, roughly square, vector-only (icon sets often sit outside any "Icons" folder).
  let iconLike = false;
  try {
    const rep = n.type === "COMPONENT_SET" ? (n.defaultVariant || n.children[0]) : n;
    if (rep && rep.width <= 64 && rep.height <= 64 && Math.abs(rep.width - rep.height) <= 4) {
      const kids = rep.findAll(() => true).slice(0, 200);
      const VEC = { VECTOR: 1, BOOLEAN_OPERATION: 1, ELLIPSE: 1, RECTANGLE: 1, LINE: 1, POLYGON: 1, STAR: 1, GROUP: 1, FRAME: 1 };
      iconLike = kids.length > 0 && kids.every(k => VEC[k.type]) && kids.some(k => k.type === "VECTOR" || k.type === "BOOLEAN_OPERATION");
    }
  } catch (e) {}
  out.push({ name: n.name, key: n.key, nodeId: n.id, type: n.type, description: n.description || undefined, variantAxes: axes, properties: props, defaultVariant: dv, source: "local", ...(iconLike ? { iconLike: true } : {}) });
}
return out;`;
	const res = await connector.executeCodeViaUI(code, 60000, fileKey);
	const value = res && typeof res === "object" && "result" in res ? res.result : res;
	if (!Array.isArray(value)) throw new Error(res?.error ?? "Could not read components from the file.");
	return value;
}

/** Keys of icon-like components (small, square, vector-only) in a file. Best-effort. */
export async function iconLikeKeys(connector: any, fileKey?: string): Promise<Set<string>> {
	const code = `await figma.loadAllPagesAsync();
const out = []; const VEC = { VECTOR: 1, BOOLEAN_OPERATION: 1, ELLIPSE: 1, RECTANGLE: 1, LINE: 1, POLYGON: 1, STAR: 1, GROUP: 1, FRAME: 1 };
for (const n of figma.root.findAllWithCriteria({ types: ["COMPONENT_SET", "COMPONENT"] })) {
  if (n.type === "COMPONENT" && n.parent && n.parent.type === "COMPONENT_SET") continue;
  const rep = n.type === "COMPONENT_SET" ? (n.defaultVariant || n.children[0]) : n;
  if (!rep || rep.width > 64 || rep.height > 64 || Math.abs(rep.width - rep.height) > 4) continue;
  try { const kids = rep.findAll(() => true).slice(0, 200); if (kids.length && kids.every(k => VEC[k.type]) && kids.some(k => k.type === "VECTOR" || k.type === "BOOLEAN_OPERATION")) out.push(n.key); } catch (e) {}
}
return out;`;
	const res = await connector.executeCodeViaUI(code, 30000, fileKey);
	const v = res && typeof res === "object" && "result" in res ? res.result : res;
	return new Set(Array.isArray(v) ? v : []);
}

async function loadCatalog(
	deps: AdherenceToolDeps,
	libraryKeys: string[],
	includeLocal: boolean,
	fileKey?: string,
): Promise<{ catalog: CatalogEntry[]; sources: Array<{ source: string; components: number; error?: string }>; variantKeys: Set<string> }> {
	const catalog: CatalogEntry[] = [];
	const sources: Array<{ source: string; components: number; error?: string }> = [];
	const variantKeys = new Set<string>();
	if (includeLocal) {
		try {
			// The cached manifest describes the ACTIVE file; a specific fileKey is read
			// from that file through the plugin, so the catalog matches what's audited.
			let local =
				deps.getLocalCatalog && !fileKey
					? await deps.getLocalCatalog()
					: await pluginCatalog(await deps.getDesktopConnector(), fileKey);
			// The cached manifest has no shape data: mark icon-like components (small, square,
			// vector-only) so an icon named "Table" doesn't win over a "Table / Data Grid".
			if (deps.getLocalCatalog && !fileKey && local.length && !local.some((e) => e.iconLike !== undefined)) {
				try {
					const keys = await iconLikeKeys(await deps.getDesktopConnector());
					if (keys.size) local = local.map((e) => (keys.has(e.key) ? { ...e, iconLike: true } : e));
				} catch {}
			}
			catalog.push(...local);
			sources.push({ source: "local", components: local.length });
		} catch (err) {
			sources.push({ source: "local", components: 0, error: err instanceof Error ? err.message : String(err) });
		}
	}
	if (libraryKeys.length > 0) {
		if (!deps.getFigmaAPI) {
			for (const k of libraryKeys) sources.push({ source: k, components: 0, error: "Library lookup needs the Figma REST API (FIGMA_ACCESS_TOKEN)." });
		} else {
			let api: any = null;
			let apiError: string | null = null;
			try {
				api = await deps.getFigmaAPI();
			} catch (err) {
				apiError = err instanceof Error ? err.message : String(err);
			}
			for (const k of libraryKeys) {
				if (!api) {
					sources.push({ source: k, components: 0, error: `Figma REST API unavailable: ${apiError}` });
					continue;
				}
				try {
					const lib = await loadLibraryCatalog(api, k);
					catalog.push(...lib.entries);
					for (const v of lib.variantKeys) variantKeys.add(v);
					sources.push({ source: k, components: lib.entries.length });
				} catch (err) {
					sources.push({ source: k, components: 0, error: err instanceof Error ? err.message : String(err) });
				}
			}
		}
	}
	return { catalog, sources, variantKeys };
}

/** The gap note for a need nothing clearly matches: it names the closest components. */
function unclearNote(it: NeedResolution): string {
	const closest = it.candidates.filter((c) => c.score >= POSSIBLE_THRESHOLD).slice(0, 3).map((c) => `"${c.name}"`);
	return `${it.need}: no clear match in the design system (closest: ${closest.join(", ")}). This is where it would go.`;
}

/** What to instantiate for a component: a set's default variant, else the component itself. */
function instantiable(c: Candidate): { name: string; key: string; nodeId?: string } {
	const target = c.defaultVariant ?? c;
	return { name: c.name, key: target.key, ...(target.nodeId ? { nodeId: target.nodeId } : {}) };
}

/**
 * A component as a caller reads it. A set is instantiated through its default
 * variant, so the set's own key isn't sent (passing it was only ever a mistake),
 * and neither is `type`, which defaultVariant already tells. Both stay for a set
 * whose variants weren't listed. `source` is sent only when several were searched:
 * with one, the top-level `sources` names it.
 */
function slim(c: Candidate, severalSources: boolean): Record<string, unknown> {
	const { name, key, type, source, ...rest } = c;
	const listedSet = !!c.defaultVariant;
	return {
		name,
		...(listedSet ? {} : { key }),
		...(type === "COMPONENT_SET" && !listedSet ? { type } : {}),
		...(severalSources ? { source } : {}),
		...rest,
	};
}

const RESOLVE_DESCRIPTION = `Before building from a design system, map each UI element the request needs (plain words, e.g. ["primary button", "date picker"]) to a REAL component. Each item comes back matched (build with it), possible (candidates to check; a person settles a real tie), or gap (the system lacks it: put the returned GAP note where it belongs, never a look-alike). Pass parts to check a matched component has what's needed (e.g. a card's image). Searches the active file; pass libraryFileKeys for published libraries. Verify the build with figma_audit_adherence.`;

const AUDIT_DESCRIPTION = `Check a built frame against the design system: hand-built look-alikes of components and new components (errors), hand-drawn vectors, values not bound to variables or styles, instance style overrides, and GAP notes (must explain themselves; a note for a component the system has is an error). Returns componentCoverage, tokenCoverage, a 0–100 score and pass/fail (minScore default 90; any error fails). libraryFileKeys also fails instances from other libraries.`;

function libraryKeysUsed(args: { libraryFileKeys?: string[] }): boolean {
	return (args.libraryFileKeys ?? []).length > 0;
}

export function registerAdherenceTools(server: McpServer, deps: AdherenceToolDeps): void {
	server.registerTool(
		"figma_resolve_components",
		{
			description: RESOLVE_DESCRIPTION,
			inputSchema: z.object({
				needs: z
					.array(z.string().min(1))
					.min(1)
					.max(40)
					.describe("The UI elements the request needs, in plain words, one per entry."),
				libraryFileKeys: z.array(z.string()).optional().describe("Published library file keys to search (REST)."),
				libraryFileUrls: z.array(z.string()).optional().describe("Published library file URLs (alternative to keys)."),
				includeLocal: z
					.boolean()
					.optional()
					.describe("Search the active file's components (default true)."),
				askUser: z
					.boolean()
					.optional()
					.describe("Ask the person about unclear matches and gaps when the client can show a form (default true)."),
				parts: z
					.array(z.object({ need: z.string(), parts: z.array(z.string()).max(12) }))
					.optional()
					.describe(
						'Parts a need must have, e.g. [{ need: "article card", parts: ["image", "title"] }]; missing ones come back as part gaps.',
					),
				onUnclear: z
					.enum(["ask", "placeholder"])
					.optional()
					.describe('"ask" (default) leaves unclear matches as questions; "placeholder" marks them with a GAP note naming the candidates.'),
				fileKey: z.string().optional().describe("Read local components from this open file instead of the active one."),
			}),
		},
		async (args, ctx) => {
			try {
				const libraryKeys = libraryKeysFrom(args);
				const { catalog, sources } = await loadCatalog(deps, libraryKeys, args.includeLocal !== false, args.fileKey);
				if (catalog.length === 0) {
					return text(
						{
							error: "No design-system components were found to match against, so nothing can be resolved. This is not the same as 'everything is a gap'.",
							sources,
							hint: "Open the Desktop Bridge in the design-system file, or pass libraryFileKeys/libraryFileUrls for the published library (needs FIGMA_ACCESS_TOKEN).",
						},
						true,
					);
				}

				const items = resolveNeeds(args.needs, catalog);
				const unresolved = items
					.map((it, i) => ({ it, i }))
					.filter(({ it }) => it.status !== "matched");

				// Let the person decide every non-match. Keyed to the exact needs and
				// candidates, so a re-run with different results asks again.
				let decisions: Record<number, { decision: "stop" | "placeholder" | "use"; component?: NeedResolution["component"] }> = {};
				let decisionSource: "user" | "none" = "none";
				if (unresolved.length > 0 && args.askUser !== false) {
					const fields: Record<string, any> = {};
					const fieldFor: Record<string, number> = {};
					// A form holds at most 15 questions; the rest keep their defaults and say so.
					const asked = unresolved.slice(0, 15);
					const notAsked = unresolved.length - asked.length;
					for (const { it, i } of asked) {
						const opts: string[] = [];
						const names: string[] = [];
						it.candidates.slice(0, 2).forEach((c, ci) => {
							if (c.score >= POSSIBLE_THRESHOLD) {
								opts.push(`use_${ci}`);
								names.push(`Use "${c.name}"`);
							}
						});
						opts.push("placeholder", "stop");
						names.push(`Add a labeled "${GAP_PREFIX} ${it.need}" placeholder`, "Stop — don't build it");
						const key = `need_${i + 1}`;
						fieldFor[key] = i;
						fields[key] = {
							type: "string",
							title: `${it.status === "gap" ? "Missing" : "Unsure"}: ${it.need}`,
							enum: opts,
							enumNames: names,
							default: it.status === "gap" ? "placeholder" : "stop",
						};
					}
					const gapList = asked.filter(({ it }) => it.status === "gap").map(({ it }) => it.need);
					const possibleList = asked.filter(({ it }) => it.status === "possible").map(({ it }) => it.need);
					const step = confirmStep(
						server,
						ctx,
						`resolve_${fingerprint(...unresolved.map(({ it }) => `${it.need}=${it.candidates.map((c) => c.key).join(",")}`))}`,
						{
							message:
								[
									gapList.length ? `The design system has nothing for: ${gapList.join(", ")}.` : "",
									possibleList.length ? `Unclear matches for: ${possibleList.join(", ")}.` : "",
									"Choose how to handle each one. Missing items default to a labeled gap note in the spot where they belong; nothing is invented.",
									notAsked ? `${notAsked} more item${notAsked === 1 ? " isn't" : "s aren't"} shown here and keep their defaults (missing → gap note; unclear → asked again).` : "",
								]
									.filter(Boolean)
									.join(" "),
							fields,
							required: Object.keys(fields),
						},
					);
					if (step.status === "ask") return step.result as any;
					if (step.status === "accepted") {
						decisionSource = "user";
						for (const [field, value] of Object.entries(step.content)) {
							const i = fieldFor[field];
							if (i === undefined) continue;
							const v = String(value);
							if (v.startsWith("use_")) {
								decisions[i] = { decision: "use", component: items[i].candidates[Number(v.slice(4))] };
							} else if (v === "placeholder") decisions[i] = { decision: "placeholder" };
							else decisions[i] = { decision: "stop" };
						}
					} else if (step.status === "declined" || step.status === "cancelled") {
						decisionSource = "user";
						// Declining means "don't build these": it covers every unresolved item, shown or not.
						decisions = Object.fromEntries(unresolved.map(({ i }) => [i, { decision: "stop" as const }]));
					}
				}

				const out = items.map((it, i) => {
					const d = decisions[i];
					const base: Record<string, unknown> = {
						need: it.need,
						status: it.status,
						...(it.component ? { component: it.component } : {}),
						...(it.status !== "matched" && it.candidates.length ? { candidates: it.candidates } : {}),
						...(it.alsoConsider ? { alsoConsider: it.alsoConsider } : {}),
						...(it.via
							? {
									via: it.via,
									note:
										it.via === "text-content"
											? "No component is named for this. It's text content, so the system's text components are offered: build it with one if it fits."
											: "No component is named for this. These are the nearest general components: build it with one if it fits.",
								}
							: {}),
					};
					if (it.status === "matched") base.action = "build-with-component";
					else if (d?.decision === "use") {
						base.action = "build-with-component";
						base.component = d.component;
						base.decidedBy = "user";
					} else if (d?.decision === "placeholder") {
						base.action = "placeholder";
						base.placeholderName = `${GAP_PREFIX} ${it.need}`;
						base.decidedBy = "user";
					} else if (d?.decision === "stop") {
						base.action = "skip";
						base.decidedBy = "user";
					} else if (it.via) {
						// Nothing is named for it, but the nearest components are known (text
						// components for text content, a general component for a specific one):
						// the agent builds with the one that fits. Not a question, and not a gap,
						// so onUnclear doesn't turn it into a note.
						base.action = "build-with-candidate";
					} else if (it.status === "gap" || args.onUnclear === "placeholder") {
						// Nobody chose otherwise: a missing piece is marked in place, never filled in.
						base.action = "placeholder";
						base.placeholderName = `${GAP_PREFIX} ${it.need}`;
						base.decidedBy = it.status === "gap" ? "default" : "onUnclear";
					} else {
						// A real question. When nobody can answer it, this is the note to place.
						base.action = "ask-user";
						base.fallbackNote = { name: `${GAP_PREFIX} ${it.need}`, note: unclearNote(it) };
					}
					if (base.action === "placeholder") {
						base.placeholderNote = it.status === "gap" ? `${it.need}: the design system has no component for this. This is where it would go.` : unclearNote(it);
					}
					return base;
				});

				// Part-level gaps for components being built.
				const partsByNeed = new Map((args.parts ?? []).map((p) => [p.need.trim().toLowerCase(), p.parts]));
				if (partsByNeed.size) {
					const toCheck = out.filter((o: any) => o.action === "build-with-component" && partsByNeed.has(String(o.need).trim().toLowerCase()));
					// The close alternatives are read too: when the matched component has none
					// of the parts, one of them may be the component that does.
					const alternatives = (o: any): CatalogEntry[] =>
						((o.alsoConsider ?? []) as string[]).map((name) => catalog.find((c) => c.name === name)).filter((c): c is CatalogEntry => !!c);
					const localIds = [
						...new Set(
							toCheck
								.flatMap((o: any) => [o.component, ...alternatives(o)])
								.map((c: any) => c?.source === "local" && c?.nodeId)
								.filter(Boolean),
						),
					] as string[];
					let anatomy: Record<string, ComponentAnatomy> = {};
					if (localIds.length) {
						try {
							const res = await (await deps.getDesktopConnector()).executeCodeViaUI(anatomyCode(localIds), 60000, args.fileKey);
							const v = res && typeof res === "object" && "result" in res ? res.result : res;
							if (v && typeof v === "object") anatomy = v;
						} catch {}
					}
					for (const o of toCheck as any[]) {
						const entry = catalog.find((c) => c.key === o.component.key) ?? o.component;
						const wanted = partsByNeed.get(String(o.need).trim().toLowerCase())!;
						const checks: PartCheck[] = checkParts(wanted, entry, anatomy[o.component.nodeId]);
						// A part the component doesn't show may be a component of its own ("links" on a
						// navigation bar → Link, a "photo" → Image). The audit rejects a gap note for any
						// part that resolves to a component (gap-but-component-exists), whatever the
						// score, so for a missing part the same test decides here: no note, and the
						// part names the component to build it with. A part that could not be checked
						// has no note at stake and may well be a layer of the component (a card's
						// "title" is not a Heading to add): it is pointed only to a component named
						// exactly for it. A part that resolves to this very component is what the
						// component is.
						for (const c of checks) {
							if (c.status === "present") continue;
							const hit = resolveNeeds([c.part], catalog)[0];
							if (hit?.status !== "matched" || !hit.component) continue;
							if (hit.component.name === o.component.name) Object.assign(c, { status: "present", foundIn: "the component itself" });
							else if (c.status === "missing" || hit.component.score === 1) c.separateComponent = instantiable(hit.component);
						}
						o.parts = checks;
						const elsewhere = new Set<string>();
						if (checks.length && checks.every((c) => c.status === "missing")) {
							for (const alt of alternatives(o)) {
								const has = checkParts(wanted, alt, alt.nodeId ? anatomy[alt.nodeId] : undefined)
									.filter((c) => c.status === "present")
									.map((c) => c.part);
								if (!has.length) continue;
								(o.alsoConsiderHas ??= {})[alt.name] = has;
								for (const part of has) elsewhere.add(part);
							}
						}
						const missing = checks.filter((c) => c.status === "missing" && !c.separateComponent && !elsewhere.has(c.part));
						if (missing.length) {
							o.missingParts = missing.map((m) => ({
								part: m.part,
								placeholderName: `${GAP_PREFIX} ${o.need} — ${m.part}`,
								placeholderNote: `${m.part}: "${o.component.name}" has no property, variant or layer named for it, and no slot to hold it. This is where the ${m.part} would go.`,
							}));
						}
					}
				}

				// Parts are checked on a matched component only. Say which entries weren't,
				// instead of returning them without a parts key.
				const partsNotChecked = (args.parts ?? []).flatMap((p) => {
					const o = out.find((x) => String(x.need).trim().toLowerCase() === p.need.trim().toLowerCase());
					if (!o) return [{ need: p.need, reason: "not one of the needs" }];
					return o.action === "build-with-component" ? [] : [{ need: p.need, reason: `action is ${o.action}: parts are checked once a component is matched` }];
				});
				const partGaps = out.reduce((n, o: any) => n + (o.missingParts?.length ?? 0), 0);
				const counts = {
					needs: items.length,
					matched: items.filter((x) => x.status === "matched").length,
					possible: items.filter((x) => x.status === "possible").length,
					gaps: items.filter((x) => x.status === "gap").length,
					// gaps counts whole needs; a missing part of a matched component is a note too.
					...(partGaps ? { partGaps } : {}),
				};
				const awaitingUser = out.filter((x) => x.action === "ask-user").map((x) => x.need);
				const severalSources = new Set(catalog.map((c) => c.source)).size > 1;
				return text({
					success: true,
					summary: counts,
					sources,
					catalogSize: catalog.length,
					decisionsBy: decisionSource,
					items: out.map((o: any) => ({
						...o,
						...(o.component ? { component: slim(o.component, severalSources) } : {}),
						...(o.candidates ? { candidates: o.candidates.map((c: Candidate) => slim(c, severalSources)) } : {}),
					})),
					...(partsNotChecked.length ? { partsNotChecked } : {}),
					rules: [
						"A match rests on the words in component.matchedOn; the need's other words were read as describing its content. If they name a different kind of control, treat the item as unclear. alsoConsider lists close alternatives.",
						"Build items whose action is build-with-component with that component (figma_instantiate_component with its key + nodeId). A component set comes with defaultVariant: instantiate that key + nodeId, plus `variant` to pick other values from variantAxes.",
						...(out.some((o) => o.action === "build-with-candidate")
							? ["For action build-with-candidate, no component is named for the need and candidates lists the nearest ones (note says why): build with the one that fits, the same way, and say which and why."]
							: []),
						`For action placeholder, put one plain frame named exactly placeholderName IN THE SPOT where the missing element belongs (same parent, same position and roughly its size), holding one text layer: placeholderNote plus what it would contain for this request. No styling that imitates a real component.`,
						`For missingParts on a built component, place each part's gap note directly next to that instance (wrap both in a layout frame named by role, e.g. "Article 1"), where the part would sit. Don't hand-build the part on top of the instance.`,
						...(out.some((o: any) => (o.parts ?? []).some((c: PartCheck) => c.separateComponent))
							? ["A part with separateComponent has a component of its own in the system (matched by name, like a need): build the part with that, in the instance's slot (foundIn names one) or beside the instance. Leave no gap note for it: the audit rejects one."]
							: []),
						...(out.some((o: any) => o.alsoConsiderHas)
							? ["alsoConsiderHas names an alternative that has parts the matched component lacks: build with it instead if it fits the need."]
							: []),
						"For action skip, build nothing for it.",
						"Never hand-build a look-alike, and never create a new component, for anything not matched.",
						"Bind every color, spacing, radius and text style to the system's variables/styles; run figma_audit_adherence on the result.",
					],
					// Every note to place, in one list: the placeholders, then the missing parts.
					...(out.some((o: any) => o.action === "placeholder" || o.missingParts)
						? {
								gapNotes: [
									...out.filter((o: any) => o.action === "placeholder").map((o: any) => ({ name: o.placeholderName, note: o.placeholderNote })),
									...out.flatMap((o: any) => (o.missingParts ?? []).map((m: any) => ({ name: m.placeholderName, note: m.placeholderNote }))),
								],
							}
						: {}),
					...(awaitingUser.length
						? {
								ai_instruction: `Before building, settle the unclear matches: ${awaitingUser.join(", ")}. Check each one's candidates with figma_get_component_details (inspect toolset — figma_enable_toolsets first if it isn't listed): if one clearly fits the need, build with it and say which and why. Where several fit equally or none clearly does, ask the user (list the candidates); if nobody can be asked, put the item's fallbackNote there as a gap note. Never hand-build them, and don't leave a gap note for something a candidate can do.`,
							}
						: {}),
				});
			} catch (err) {
				logger.error({ err }, "figma_resolve_components failed");
				return text({ error: err instanceof Error ? err.message : String(err) }, true);
			}
		},
	);

	server.registerTool(
		"figma_audit_adherence",
		{
			description: AUDIT_DESCRIPTION,
			inputSchema: z.object({
				nodeId: z.string().optional().describe("Root of the composition to audit. Defaults to the single selected node."),
				libraryFileKeys: z
					.array(z.string())
					.optional()
					.describe("If set, instances must come from these published libraries (or the file itself if allowLocal); anything else is off-system."),
				allowLocal: z
					.boolean()
					.optional()
					.describe("With libraryFileKeys: also allow components defined in this file. Default true."),
				minScore: z.number().min(0).max(100).optional().describe("Pass threshold for the 0–100 score. Default 90."),
				maxNodes: z.number().int().min(50).max(20000).optional().describe("Walk limit. Default 5000."),
				maxFindings: z.number().int().min(1).max(500).optional().describe("Findings returned (sorted by severity). Default 100."),
				fileKey: z.string().optional().describe("Run against this connected file instead of the active one."),
			}),
		},
		async (args) => {
			try {
				const connector = await deps.getDesktopConnector();
				const libraryKeys = args.libraryFileKeys ?? [];
				const { catalog, sources, variantKeys } = await loadCatalog(deps, libraryKeys, true, args.fileKey);
				const componentNames = [
					...new Set(
						catalog
							.map((c) => c.name.split("/").pop()!.trim().toLowerCase())
							.filter((n) => n.length >= 3),
					),
				];
				const code = buildAuditCode({
					nodeId: args.nodeId,
					maxNodes: args.maxNodes ?? 5000,
					componentNames,
					// With no catalog there's no telling whether the system has a "sidebar".
					...(catalog.length > 0 ? { vocabulary: componentsNamedLike(UI_VOCABULARY, catalog) } : {}),
				});
				const res = await connector.executeCodeViaUI(code, 120000, args.fileKey);
				const raw = res && typeof res === "object" && "result" in res ? res.result : res;
				if (!raw || raw.error) {
					return text({ error: raw?.error ?? res?.error ?? "Audit failed to run in the plugin.", hint: "Pass a nodeId of the generated frame (or select it) in the connected file." }, true);
				}

				const findings: any[] = raw.findings ?? [];
				// Off-system components: only checkable against the given libraries.
				// Asked to check against libraries but none loaded: the off-system check
				// can't run, so the audit can't vouch for it — fail loudly, don't pass.
				const offSystemUnchecked = libraryKeys.length > 0 && variantKeys.size === 0;
				if (offSystemUnchecked) {
					findings.push({
						rule: "off-system-check-unavailable",
						severity: "error",
						message: `Couldn't load the libraries in libraryFileKeys (${sources.filter((x) => x.error).map((x) => `${x.source}: ${x.error}`).join("; ") || "no components returned"}), so instances weren't checked against them. Fix access (FIGMA_ACCESS_TOKEN, file key) and re-run.`,
					});
				}
				if (libraryKeys.length > 0 && variantKeys.size > 0) {
					const allowLocal = args.allowLocal !== false;
					for (const u of raw.componentsUsed ?? []) {
						const inLib = (u.key && variantKeys.has(u.key)) || (u.setKey && variantKeys.has(u.setKey));
						const ok = inLib || (u.source === "local" && allowLocal);
						u.inAllowedLibraries = ok;
						if (!ok) {
							// A component swapped into another instance, or added to its slot, is checked too.
							const how = [u.count ? `${u.count}×` : "", u.swappedIn ? `${u.swappedIn}× inside another instance` : ""].filter(Boolean).join(", ");
							findings.push({
								nodeId: u.nodeIds?.[0],
								name: u.name,
								type: "INSTANCE",
								rule: "off-system-component",
								severity: "error",
								// nodeIds holds at most five: say so, or five of six get replaced.
								message: `"${u.name}" (${how}) isn't from the allowed libraries.${u.moreNodeIds ? ` The first ${u.nodeIds?.length ?? 0} ids are listed.` : ""}`,
								nodeIds: u.nodeIds,
								...(u.moreNodeIds ? { moreNodeIds: u.moreNodeIds } : {}),
							});
						}
					}
				}

				// Gap notes: must explain themselves, and must be real gaps.
				const gapDetails: Array<{ nodeId: string; need: string; note: string }> = raw.gapDetails ?? [];
				for (const g of gapDetails) {
					const needWords = new Set(tokenize(g.need));
					const extra = String(g.note).toLowerCase().split(/[^a-z0-9]+/).filter((w) => w.length > 2 && !needWords.has(w));
					if (extra.length < 4) {
						findings.push({ nodeId: g.nodeId, name: `${GAP_PREFIX} ${g.need}`, rule: "gap-unexplained", severity: "warning", message: `Gap note for "${g.need}" doesn't explain what goes here and why it's missing. Add one sentence.` });
					}
					const [whole, part] = g.need.split(/\s+[—–-]\s+/);
					const check = part ? part : whole;
					const hit = resolveNeeds([check], catalog)[0];
					if (hit?.status === "matched" && hit.component) {
						const exact = tokenize(hit.component.name.split("/").pop() ?? "").join(" ") === tokenize(check).join(" ");
						findings.push({
							nodeId: g.nodeId,
							name: `${GAP_PREFIX} ${g.need}`,
							rule: "gap-but-component-exists",
							severity: exact && !part ? "error" : "warning",
							message: `Marked as missing, but the system has "${hit.component.name}"${part ? ` — it may cover the ${part}` : ""}. Use it instead of a gap note.`,
							component: hit.component.name,
						});
					}
				}

				const s = raw.stats;
				const inventions = s.imitations + s.suspects + s.newComponents + s.handDrawnVectors;
				const componentCoverage = s.instances + inventions > 0 ? s.instances / (s.instances + inventions) : null;
				const tokenCoverage = s.styledProps > 0 ? s.boundProps / s.styledProps : null;
				const parts = [componentCoverage, tokenCoverage].filter((x): x is number => x !== null);
				const score = parts.length ? Math.round((parts.reduce((a, b) => a + b, 0) / parts.length) * 100) : 100;
				const sevRank: Record<string, number> = { error: 0, warning: 1, info: 2 };
				findings.sort((a, b) => (sevRank[a.severity] ?? 3) - (sevRank[b.severity] ?? 3));
				const errors = findings.filter((f) => f.severity === "error").length;
				const warnings = findings.filter((f) => f.severity === "warning").length;
				const minScore = args.minScore ?? 90;
				const pass = errors === 0 && score >= minScore && !s.truncated;
				const byRule: Record<string, number> = {};
				for (const f of findings) byRule[f.rule] = (byRule[f.rule] ?? 0) + 1;
				const maxFindings = args.maxFindings ?? 100;

				return text({
					success: true,
					pass,
					score,
					minScore,
					componentCoverage: componentCoverage === null ? null : Math.round(componentCoverage * 1000) / 1000,
					tokenCoverage: tokenCoverage === null ? null : Math.round(tokenCoverage * 1000) / 1000,
					root: raw.root,
					file: raw.file,
					counts: { errors, warnings, info: findings.length - errors - warnings, byRule },
					stats: s,
					componentsUsed: raw.componentsUsed,
					declaredGaps: raw.gaps,
					gapNotes: gapDetails,
					catalogSources: sources,
					findings: findings.slice(0, maxFindings),
					findingsTruncated: findings.length > maxFindings,
					scoring:
						"componentCoverage = instances ÷ (instances + imitations + hand-built suspects + new components + hand-drawn vectors); info-level name-only matches don't count. tokenCoverage = bound ÷ styled properties outside instances (fills, strokes, spacing, radius, effects, text styles). score = mean of the two × 100. Fails on any error, on score < minScore, or if the walk was truncated. In componentsUsed, count is instances placed in the frame and swappedIn those put inside another instance by a swap or a slot: not counted as instances, though a frame named after a component counts them as holding it. Layout (wrapping, overlap, clipping) is not checked: look at a screenshot.",
					...(s.truncated ? { warning: `Stopped after ${s.nodesVisited} nodes${s.nestedChecked ? ` and ${s.nestedChecked} instances nested in them` : ""}; raise maxNodes or audit a smaller frame. A truncated audit never passes.` } : {}),
					...(raw.gaps?.length ? { gapNote: `${raw.gaps.length} declared gap placeholder(s): ${raw.gaps.join(", ")}. These are reported, not scored.` } : {}),
				});
			} catch (err) {
				logger.error({ err }, "figma_audit_adherence failed");
				return text({ error: err instanceof Error ? err.message : String(err) }, true);
			}
		},
	);

	server.registerTool(
		"figma_audit_code_adherence",
		{
			description:
				"Check generated CODE against the design system — the code-side twin of figma_audit_adherence and the evidence for an independent grader. Flags: re-implementing a component the system already has (error), references to tokens that don't exist (error, when tokensPath/tokens is given), raw <button>/<input>/<select>/<textarea>/<dialog>/<table> where the system has a component, hardcoded colors and spacing/radius/type lengths instead of tokens, Tailwind arbitrary values like bg-[#fff] or p-[13px], and inline styles. Counts system component usage from imports of designSystem.packages. Returns componentCoverage, tokenCoverage, a 0–100 score and pass/fail (minScore, default 90; any error fails), with file:line for every finding. Static and deterministic. Pass files (local paths) or sources ({path, content}).",
			inputSchema: z.object({
				files: z.array(z.string()).optional().describe("Local file paths to check (Local Mode)."),
				sources: z
					.array(z.object({ path: z.string(), content: z.string() }))
					.optional()
					.describe("Inline file contents (works in every mode)."),
				designSystem: z
					.object({
						packages: z.array(z.string()).optional().describe('Import sources that are the design system, e.g. ["@acme/ui", "@/components/ui"].'),
						components: z.array(z.string()).optional().describe("Component names the system provides, if not discoverable from imports."),
						componentsDir: z
							.string()
							.optional()
							.describe('Folder of the system\'s component files (e.g. "src/components/ui"); names come from file names (dropdown-menu.tsx → DropdownMenu). Local Mode.'),
						tokensPath: z.string().optional().describe("Token file (CSS custom properties or DTCG/nested JSON) — enables unknown-token checks."),
						tokens: z.array(z.string()).optional().describe("Token names, as an alternative to tokensPath."),
					})
					.describe("What counts as the design system."),
				minScore: z.number().min(0).max(100).optional().describe("Pass threshold. Default 90."),
				maxFindings: z.number().int().min(1).max(500).optional().describe("Findings returned. Default 100."),
			}),
		},
		async (args) => {
			try {
				const sources: CodeSource[] = [...(args.sources ?? [])];
				const unreadable: string[] = [];
				if (args.files?.length) {
					if (!deps.readFile) {
						return text({ error: "Reading files needs Local Mode. Pass `sources` with the file contents instead." }, true);
					}
					for (const f of args.files) {
						try {
							sources.push({ path: f, content: await deps.readFile(f) });
						} catch {
							unreadable.push(f);
						}
					}
				}
				if (sources.length === 0) return text({ error: "No code to check: pass files or sources.", unreadable }, true);

				let components = args.designSystem.components;
				if (args.designSystem.componentsDir) {
					if (!deps.listDir) return text({ error: "componentsDir needs Local Mode; pass designSystem.components instead." }, true);
					components = [...(components ?? []), ...componentNamesFromFiles(await deps.listDir(args.designSystem.componentsDir))];
				}
				let tokens = args.designSystem.tokens;
				if (args.designSystem.tokensPath) {
					if (!deps.readFile) return text({ error: "tokensPath needs Local Mode; pass designSystem.tokens instead." }, true);
					tokens = [...(tokens ?? []), ...tokenNamesFrom(args.designSystem.tokensPath, await deps.readFile(args.designSystem.tokensPath))];
				}
				const result = auditCode(sources, { ...args.designSystem, components, tokens });
				const verdict = scoreCodeAudit(result, args.minScore ?? 90);
				const sevRank: Record<string, number> = { error: 0, warning: 1, info: 2 };
				result.findings.sort((a, b) => sevRank[a.severity] - sevRank[b.severity] || a.file.localeCompare(b.file) || a.line - b.line);
				const byRule: Record<string, number> = {};
				for (const f of result.findings) byRule[f.rule] = (byRule[f.rule] ?? 0) + 1;
				const maxFindings = args.maxFindings ?? 100;
				return text({
					success: true,
					...verdict,
					minScore: args.minScore ?? 90,
					files: result.files,
					...(unreadable.length ? { unreadable } : {}),
					stats: result.stats,
					componentsUsed: result.componentsUsed,
					counts: { errors: verdict.errors, warnings: verdict.warnings, byRule },
					findings: result.findings.slice(0, maxFindings),
					findingsTruncated: result.findings.length > maxFindings,
					...(args.designSystem.packages?.length || components?.length
						? {}
						: { warning: "No designSystem.packages or components given, so component usage and re-implementations can't be checked — only tokens and literals." }),
					scoring:
						"componentCoverage = system component uses ÷ (uses + re-implementations + raw elements the system covers). tokenCoverage = valid token references ÷ (token references + hardcoded literals). score = mean × 100. Fails on any error or score < minScore.",
				});
			} catch (err) {
				logger.error({ err }, "figma_audit_code_adherence failed");
				return text({ error: err instanceof Error ? err.message : String(err) }, true);
			}
		},
	);

	server.registerTool(
		"figma_check_library_parity",
		{
			description:
				"Library-level parity between a Figma component library and its code counterpart: which components exist on both sides, which are only in Figma, and which are only in code. Pairs by exact name, then the same words ignoring case/punctuation/folders, then the same UI concept (only when unambiguous, so nothing is force-paired). Archived/deprecated/private Figma components are listed separately, not counted as missing. Figma side: the active file's components (default) and/or published libraries (libraryFileKeys, REST). Code side: componentsDir (file names, Local Mode) and/or a components list. With manifestPath (Custom Elements Manifest) or — for React libraries — componentsDir alone (cva variants and literal-union/boolean props read from source), each pair is also compared prop by prop. Then use figma_check_design_parity on a pair for visual specs. Deterministic; it reports differences and decides nothing.",
			inputSchema: z.object({
				componentsDir: z.string().optional().describe('Folder of the code library\'s component files, e.g. "src/components/ui" (Local Mode).'),
				components: z.array(z.string()).optional().describe("Code component names (alternative or addition to componentsDir)."),
				libraryFileKeys: z.array(z.string()).optional().describe("Published Figma library file keys (REST)."),
				includeLocal: z.boolean().optional().describe("Include components defined in the active Figma file. Default true."),
				manifestPath: z
					.string()
					.optional()
					.describe("custom-elements.json (Custom Elements Manifest) of the code library — enables property-level parity: Figma variant axes and component properties vs. code props and slots. React wrappers built with @lit/react share these props. Local Mode."),
				manifestJson: z.string().optional().describe("The manifest's contents, as an alternative to manifestPath (any mode)."),
				classPrefixes: z.array(z.string()).optional().describe('Class-name prefixes to strip when matching, e.g. ["AL"] for ALButton → Button.'),
				contractsDir: z
					.string()
					.optional()
					.describe("Folder of component contract files (*.contract.json with props[].bindings.figma.omit / pairWith) — decisions already on record: omitted props aren't drift, and recorded pairings beat automatic matching. Local Mode."),
				decisions: z
					.record(
						z.string(),
						z.object({
							omit: z.array(z.string()).optional().describe("Code props deliberately not in Figma."),
							pairWith: z.record(z.string(), z.string()).optional().describe("Code prop → Figma axis/property name."),
						}),
					)
					.optional()
					.describe('Inline decisions per component (key: code component or tag name), e.g. { "button": { "omit": ["fullWidth"], "pairWith": { "isPill": "Shape" } } }.'),
			}),
		},
		async (args) => {
			try {
				let cem: any = null;
				if (args.manifestJson) cem = JSON.parse(args.manifestJson);
				else if (args.manifestPath) {
					if (!deps.readFile) return text({ error: "manifestPath needs Local Mode; pass manifestJson instead." }, true);
					cem = JSON.parse(await deps.readFile(args.manifestPath));
				}
				const cemIndex = cem ? indexCem(cem, args.classPrefixes ?? []) : null;
				const decisionIndex = new Map<string, ComponentDecisions>();
				if (args.contractsDir) {
					if (!deps.listDir || !deps.readFile) return text({ error: "contractsDir needs Local Mode; pass decisions instead." }, true);
					const files = (await deps.listDir(args.contractsDir)).filter((f) => f.endsWith(".contract.json"));
					const contracts: any[] = [];
					for (const f of files) {
						try {
							contracts.push(JSON.parse(await deps.readFile(`${args.contractsDir.replace(/\/$/, "")}/${f}`)));
						} catch {}
					}
					for (const [k, v] of decisionsFromContracts(contracts)) decisionIndex.set(k, v);
				}
				for (const [k, v] of Object.entries(args.decisions ?? {})) {
					decisionIndex.set(k.toLowerCase().replace(/[^a-z0-9]/g, ""), v);
				}
				let code = [...(args.components ?? [])];
				// Without a manifest, React sources in componentsDir give prop-level parity:
				// cva variant groups and literal-union / boolean props.
				let reactIndex: Map<string, CodeComponent> | null = null;
				if (!cemIndex && args.componentsDir && deps.listDir && deps.readFile) {
					reactIndex = new Map();
					const dir = args.componentsDir.replace(/\/$/, "");
					for (const entry of await deps.listDir(dir)) {
						const [name] = componentNamesFromFiles([entry]);
						if (!name) continue;
						const candidates = /\.(tsx|jsx)$/i.test(entry)
							? [`${dir}/${entry}`]
							: [`${dir}/${entry}/${entry}.tsx`, `${dir}/${entry}/${name}.tsx`, `${dir}/${entry}/index.tsx`, `${dir}/${entry}/${entry}.jsx`];
						for (const file of candidates) {
							try {
								const comp = reactComponentFromSource(await deps.readFile(file), name);
								reactIndex.set(name.toLowerCase().replace(/[^a-z0-9]/g, ""), comp);
								break;
							} catch {}
						}
					}
				}
				if (cemIndex && code.length === 0 && !args.componentsDir) {
					// Code components straight from the manifest's custom elements.
					const names = new Set<string>();
					for (const c of cemIndex.values()) {
						const raw = c.tagName ? c.tagName.replace(/^[a-z]+-/, "") : c.className ?? "";
						names.add(raw.split("-").map((w) => (w ? w[0].toUpperCase() + w.slice(1) : "")).join(""));
					}
					code = [...names].filter(Boolean);
				}
				if (args.componentsDir) {
					if (!deps.listDir) return text({ error: "componentsDir needs Local Mode; pass components instead." }, true);
					code = [...code, ...componentNamesFromFiles(await deps.listDir(args.componentsDir))];
				}
				code = [...new Set(code)];
				if (code.length === 0) return text({ error: "No code components given: pass componentsDir or components." }, true);
				// Property-level parity needs component property definitions, which only
				// the plugin can read — so with a manifest, the local side comes from it.
				const { catalog, sources } = await loadCatalog(
					cemIndex || (!cemIndex && args.componentsDir) ? { ...deps, getLocalCatalog: undefined } : deps,
					args.libraryFileKeys ?? [],
					args.includeLocal !== false,
				);
				if (catalog.length === 0) {
					return text({ error: "No Figma components found to compare against.", sources, hint: "Open the Desktop Bridge in the library file, or pass libraryFileKeys." }, true);
				}
				const r = pairLibraries(catalog, code);
				let props: any[] | undefined;
				if (reactIndex && reactIndex.size > 0) {
					const byKey = new Map(catalog.map((c) => [c.key, c]));
					const nk = (x?: string) => (x ?? "").toLowerCase().replace(/[^a-z0-9]/g, "");
					props = r.pairs.map((p) => {
						const fig = byKey.get(p.figma.key)!;
						const codeComp = reactIndex!.get(nk(p.code));
						if (!codeComp) return { component: fig.name, status: "unknown", note: `Couldn't read props for "${p.code}" from source.` };
						const dec = decisionIndex.get(nk(p.code)) ?? decisionIndex.get(nk(fig.name.split("/").pop()));
						return compareComponentProps({ name: fig.name, variantAxes: fig.variantAxes ?? [], properties: fig.properties }, codeComp, dec);
					});
				} else if (cemIndex) {
					const byKey = new Map(catalog.map((c) => [c.key, c]));
					props = r.pairs.map((p) => {
						const fig = byKey.get(p.figma.key)!;
						const codeComp = cemIndex.get(p.code.toLowerCase().replace(/[^a-z0-9]/g, "")) ?? cemIndex.get(fig.name.split("/").pop()!.toLowerCase().replace(/[^a-z0-9]/g, ""));
						if (!codeComp) return { component: fig.name, status: "no-manifest-entry", note: `No custom element in the manifest matches "${p.code}".` };
						if (!fig.properties && libraryKeysUsed(args)) {
							return { component: fig.name, status: "unknown", note: "Property definitions are only readable from the open file (Desktop Bridge), not from a published library over REST." };
						}
						const nk = (x?: string) => (x ?? "").toLowerCase().replace(/[^a-z0-9]/g, "");
						const dec =
							decisionIndex.get(nk(codeComp.tagName)) ?? decisionIndex.get(nk(p.code)) ?? decisionIndex.get(nk(fig.name.split("/").pop()));
						return compareComponentProps({ name: fig.name, variantAxes: fig.variantAxes ?? [], properties: fig.properties }, codeComp, dec);
					});
				}
				const coverage = r.pairs.length / Math.max(1, r.pairs.length + r.figmaOnly.length + r.codeOnly.length);
				const propSummary = props
					? {
							inSync: props.filter((x) => x.status === "in-sync").length,
							drift: props.filter((x) => x.status === "drift").length,
							unchecked: props.filter((x) => x.status !== "in-sync" && x.status !== "drift").length,
						}
					: undefined;
				return text({
					success: true,
					summary: {
						paired: r.pairs.length,
						figmaOnly: r.figmaOnly.length,
						codeOnly: r.codeOnly.length,
						coverage: Math.round(coverage * 1000) / 1000,
						...(propSummary ? { properties: propSummary } : {}),
					},
					sources,
					pairs: r.pairs,
					figmaOnly: r.figmaOnly,
					codeOnly: r.codeOnly,
					...(r.retiredInFigma.length ? { retiredInFigma: r.retiredInFigma } : {}),
					...(props
						? {
								propertyParity: props.filter((x) => x.status !== "in-sync"),
								inSyncComponents: props.filter((x) => x.status === "in-sync").map((x) => x.component),
								propertyRules:
									"State axes: hover/focus/active need no prop; other states (Disabled, Error…) must map to a boolean prop. Other axes: same-name enum prop (values compared; Figma 'Default' = the code's omitted value), or a boolean flag (Shape=Pill → isPill, Label=Hidden → hideLabel). Figma 'Slot X' / 'Show X' / 'Text' properties map to slots or flags. Code-only props exclude non-visual ones (href, aria-*, value…).",
							}
						: {}),
					nextSteps: [
						"For each pair, run figma_check_design_parity (nodeId + codeSpec from the code file) to find property-level drift.",
						"figmaOnly / codeOnly are gaps on the other side: report them to the person; don't create components to close them without approval.",
						"Pairs matched by 'concept' are inferred from synonyms. Confirm them before relying on them.",
					],
				});
			} catch (err) {
				logger.error({ err }, "figma_check_library_parity failed");
				return text({ error: err instanceof Error ? err.message : String(err) }, true);
			}
		},
	);
}
