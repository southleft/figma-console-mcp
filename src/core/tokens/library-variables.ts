/**
 * Variables from other libraries ("cross-library" aliases).
 *
 * A file's variables often alias variables published from another library
 * (a primitives library behind a theme). Those targets aren't among the
 * file's local variables, so the converter couldn't resolve them: DTCG kept
 * an opaque `{__library:VariableID:…}` reference and every other format
 * skipped the token. The Plugin API can read those variables anyway
 * (`getVariableByIdAsync` returns remote variables a file references, with
 * values and their collection), so exports fetch them and include them:
 *
 *   - DTCG keeps them as their own sets, flagged `library` in the set's
 *     $extensions, so every reference in the file resolves and import knows
 *     never to create them.
 *   - Other formats get the referenced value written in place (per mode),
 *     without the library tokens themselves.
 */
import type { IFigmaConnector } from "../figma-connector.js";
import { bareReference, buildTokenLookup, isOpaqueLibraryRef, pickAliasMode, pickPrimaryMode, slugifySetName } from "./alias-resolver.js";
import { canonicalizeTokenValueForComparison, hexToRawRgba } from "./dialect.js";
import { rgbaToHex } from "./figma-converter.js";
import { styleDictionaryValueMode } from "./formatters/style-dictionary-v3.js";
import { composedAlpha, isComposedColor, isVariableAlias } from "./composed-value.js";
import { FIGMA_MCP_EXTENSION_KEY, type Token, type TokenDocument, type TokenSet, type TokenValue } from "./types.js";

/** Stop following chains past this many library variables (a guard, not a limit real files reach). */
export const LIBRARY_VARIABLE_LIMIT = 10000;

export interface LibraryVariables {
	/** Library collections, as the converter expects them, flagged `library`. */
	collections: any[];
	/** Library variables, flagged `remote`. */
	variables: any[];
	/** Referenced IDs Figma couldn't return (deleted, or a library the file can't read). */
	missing: string[];
	/**
	 * Referenced IDs that turned out to be local variables (missing from the
	 * variables the caller read, e.g. created since a stale snapshot): not
	 * library variables, so they aren't counted as missing ones.
	 */
	local?: string[];
	/** Referenced IDs not read because the walk stopped at LIBRARY_VARIABLE_LIMIT (not missing). */
	unread?: string[];
	/** True when the chain walk stopped at LIBRARY_VARIABLE_LIMIT. */
	truncated: boolean;
}

function aliasTargets(value: unknown): string[] {
	if (isVariableAlias(value)) return typeof value.id === "string" ? [value.id] : [];
	if (isComposedColor(value)) return [...aliasTargets(value.color), ...aliasTargets(value.opacity)];
	return [];
}

/**
 * Alias targets that aren't among the payload's variables. With
 * `collectionIds`, only variables in those collections count — so an export
 * fetches only what the collections it writes actually reference (not what
 * an excluded extended collection or an out-of-scope collection points at).
 * With `modes`, only those modes' values count, as the converter applies the
 * same filter: a collection with none of them exports no values, so its
 * aliases are read only when an exported token's alias reaches it.
 */
export function unknownAliasIds(
	payload: { variables: any[]; collections?: any[] },
	collectionIds?: string[],
	modes?: string[] | "all",
): string[] {
	const inScope = collectionIds?.length
		? new Set(collectionIds)
		: payload.collections
			? new Set(payload.collections.map((c) => c.id))
			: null;
	// Mode IDs to read per collection, when a modes filter applies.
	const wanted = new Map<string, Set<string>>();
	if (Array.isArray(modes) && modes.length > 0) {
		for (const c of payload.collections ?? []) {
			// Library collections keep all their modes (as the converter does).
			if (c.library) continue;
			const ids = (c.modes ?? []).filter((m: any) => modes.includes(m.name)).map((m: any) => m.modeId);
			wanted.set(c.id, new Set(ids));
		}
	}
	const byId = new Map(payload.variables.map((v) => [v.id, v]));
	const unknown = new Set<string>();
	// Local variables in another collection (or outside the scope) that
	// in-scope ones alias: their own aliases count too (Theme → Brand →
	// library), since the converter resolves composed colors through them.
	// Every mode of those, as the converter may land in any of them (a mode
	// the filter excluded, when the alias has no same-named mode).
	const visited = new Set<string>();
	const queue: any[] = [];
	// `allModes`: a variable reached through such an alias, whose every mode
	// may be used, so every local target of it is followed the same way.
	// A same-collection target missing a kept mode resolves in another mode
	// (the converter falls back to the collection's default): follow it too.
	const missesAKeptMode = (target: any, keep?: Set<string>) => {
		if (!keep) return false;
		for (const m of keep) if (target.valuesByMode?.[m] === undefined) return true;
		return false;
	};
	const visit = (v: any, keep?: Set<string>, allModes = false) => {
		// (A variable's own missing mode is just left out by the converter.)
		for (const [modeId, value] of Object.entries(v.valuesByMode ?? {})) {
			if (keep && !keep.has(modeId)) continue;
			for (const id of aliasTargets(value)) {
				const target = byId.get(id);
				if (!target) unknown.add(id);
				else if (
					!visited.has(id) &&
					(allModes ||
						target.variableCollectionId !== v.variableCollectionId ||
						(inScope && !inScope.has(target.variableCollectionId)) ||
						missesAKeptMode(target, keep))
				) {
					visited.add(id);
					queue.push(target);
				}
			}
		}
	};
	for (const v of payload.variables) {
		if (inScope && !inScope.has(v.variableCollectionId)) continue;
		visit(v, wanted.get(v.variableCollectionId));
	}
	while (queue.length > 0) visit(queue.pop(), undefined, true);
	return [...unknown];
}

/**
 * Plugin-side walk: read each referenced variable, follow its own aliases,
 * and read each collection once. Read-only. With `anchors` (local variables
 * from the variables being exported) and a plugin that can't report its
 * file key, it first checks it's running in their file: at least one must be
 * a local variable there with the same name (local IDs are per-file
 * counters, so an ID alone can exist elsewhere). A duplicate of the file
 * passes this check (same IDs and names); only the file key tells them
 * apart, and current plugins report it.
 */
function libraryScript(ids: string[], limit: number, anchors: Anchor[] = [], expectFileKey?: string): string {
	// Each level of the walk is read in parallel; levels follow alias chains.
	return `
const anchors = ${JSON.stringify(anchors)};
const expectedKey = ${JSON.stringify(expectFileKey ?? null)};
// A known wrong file stops before the walk (which can take many seconds).
if (expectedKey && figma.fileKey && figma.fileKey !== expectedKey) return { wrongFile: true, fileKey: figma.fileKey };
// Only when the file key can't be compared (the plugin reports none, or the
// caller doesn't know the expected one): anchors come from the caller's
// variables, which may be a stale snapshot, so they're the fallback.
if (anchors.length && !(expectedKey && figma.fileKey)) {
	const found = await Promise.all(anchors.map((a) => figma.variables.getVariableByIdAsync(a.id).catch(() => null)));
	if (!found.some((v, i) => v && !v.remote && v.name === anchors[i].name)) return { wrongFile: true, fileKey: figma.fileKey || null };
}
let level = ${JSON.stringify(ids)};
const seen = new Set(level);
const variables = [];
const missing = [];
const unread = [];
const local = [];
const collectionIds = new Set();
let truncated = false;
const targetsOf = (val) => {
	if (val && val.type === 'VARIABLE_ALIAS') return [val.id];
	if (val && typeof val === 'object' && 'color' in val && 'opacity' in val && !('r' in val)) return [val.color, val.opacity].filter((p) => p && p.type === 'VARIABLE_ALIAS').map((p) => p.id);
	return [];
};
while (level.length) {
	if (variables.length + level.length > ${limit}) { const keep = Math.max(0, ${limit} - variables.length); unread.push(...level.slice(keep)); level = level.slice(0, keep); truncated = true; }
	const found = await Promise.all(level.map((id) => figma.variables.getVariableByIdAsync(id).catch(() => null)));
	const next = [];
	found.forEach((v, i) => {
		// Not found, or not actually from another library (a local variable the
		// caller's snapshot didn't have): neither can be included as a library token.
		if (!v) { missing.push(level[i]); return; }
		if (!v.remote) { local.push(level[i]); return; }
		const valuesByMode = {};
		for (const [modeId, val] of Object.entries(v.valuesByMode)) {
			valuesByMode[modeId] = val;
			for (const t of targetsOf(val)) if (!seen.has(t)) { seen.add(t); next.push(t); }
		}
		collectionIds.add(v.variableCollectionId);
		variables.push({ id: v.id, name: v.name, key: v.key, resolvedType: v.resolvedType, variableCollectionId: v.variableCollectionId, description: v.description || '', scopes: v.scopes, valuesByMode, remote: true });
	});
	// Chain targets of the variables read at the cut-off level weren't read either.
	if (truncated) { unread.push(...next); break; }
	level = next;
}
// Variable IDs per collection in one pass (not a filter per collection).
const idsByCollection = new Map();
for (const v of variables) {
	if (!idsByCollection.has(v.variableCollectionId)) idsByCollection.set(v.variableCollectionId, []);
	idsByCollection.get(v.variableCollectionId).push(v.id);
}
const collections = (await Promise.all([...collectionIds].map((cid) => figma.variables.getVariableCollectionByIdAsync(cid).catch(() => null)))).filter(Boolean).map((c) => ({ id: c.id, name: c.name, key: c.key, modes: c.modes, variableIds: idsByCollection.get(c.id) || [], library: { collectionKey: c.key } }));
// A variable whose collection couldn't be read can't be placed in a set:
// report it missing (references stay opaque) rather than half-include it.
const readCollections = new Set(collections.map((c) => c.id));
const placed = variables.filter((v) => readCollections.has(v.variableCollectionId));
for (const v of variables) if (!readCollections.has(v.variableCollectionId)) missing.push(v.id);
return { variables: placed, collections, missing, unread, local, truncated, fileKey: figma.fileKey || null };
`;
}

/** Whether a variable ID is a library variable's (VariableID:<key>/<id>); a local one has no key part. */
export function isLibraryVariableId(id: string): boolean {
	return id.includes("/");
}

/** A variable of the file being exported, used to check a read runs in that file. */
export interface Anchor {
	id: string;
	name: string;
}

/** Fetch the library variables behind `ids` (and the chains they alias) through the Desktop Bridge. */
export async function fetchLibraryVariables(
	connector: Pick<IFigmaConnector, "executeCodeViaUI">,
	ids: string[],
	fileKey?: string,
	opts: { expectFileKey?: string; anchors?: Anchor[] } = {},
): Promise<LibraryVariables> {
	if (ids.length === 0) return { collections: [], variables: [], missing: [], truncated: false };
	const res = await connector.executeCodeViaUI(libraryScript(ids, LIBRARY_VARIABLE_LIMIT, opts.anchors, opts.expectFileKey), 60000, fileKey);
	const out = res?.result;
	// Variable IDs only mean something in the file that references them. The
	// script checks, in the same call so a file switch can't slip in, that
	// it runs there: by the file key it reports (when the caller knows the
	// expected one) and by the anchors (variables of the exported file), which
	// also covers a plugin that can't report its key.
	if (out?.wrongFile || (opts.expectFileKey && out?.fileKey && out.fileKey !== opts.expectFileKey)) {
		throw new Error("a different Figma file is open than the one whose variables were read");
	}
	if (!res?.success || !out || !Array.isArray(out.variables)) {
		throw new Error(res?.error || "the plugin returned no library variables");
	}
	return {
		collections: Array.isArray(out.collections) ? out.collections : [],
		variables: out.variables,
		missing: Array.isArray(out.missing) ? out.missing : [],
		local: Array.isArray(out.local) ? out.local : [],
		unread: Array.isArray(out.unread) ? out.unread : [],
		truncated: out.truncated === true,
	};
}

/**
 * The Token Browser's library reader for a connector. `routesByFileKey`:
 * whether the connector can send the read to a given file (Local Mode); when
 * it can't (Cloud Mode), the read runs in the paired file and is checked
 * against the expected key in the same call.
 */
export function libraryReader(
	getConnector: () => Promise<Pick<IFigmaConnector, "executeCodeViaUI">>,
	opts: { routesByFileKey: boolean },
): (ids: string[], fileKey?: string, anchors?: Anchor[]) => Promise<LibraryVariables> {
	return async (ids, fileKey, anchors) =>
		fetchLibraryVariables(await getConnector(), ids, opts.routesByFileKey ? fileKey : undefined, { expectFileKey: fileKey, anchors });
}

/**
 * The payload plus the library collections and variables (library ones never
 * duplicate local ones). Collection names become token set names, and every
 * library collection's name carries a short tag from its key —
 * "palette/light (a1b2c3)" — so a set's name doesn't depend on which other
 * collections an export happened to include (two libraries can both have
 * "palette/light", and a scoped export might see only one), and never
 * collides with a local collection. The tag lengthens in the unlikely case
 * that a name is still taken.
 */
export function withLibraryVariables<P extends { collections: any[]; variables: any[] }>(payload: P, lib: LibraryVariables): P {
	// Nothing read: the same payload, so callers can tell nothing changed.
	if (lib.variables.length === 0 && lib.collections.length === 0) return payload;
	const localCollections = new Set(payload.collections.map((c) => c.id));
	const localVariables = new Set(payload.variables.map((v) => v.id));
	const added = lib.collections
		.filter((c) => !localCollections.has(c.id))
		.sort((a, b) => String(a.key ?? a.id).localeCompare(String(b.key ?? b.id)));
	// Sets are keyed by their slug ("Primitives" and "primitives" are the same
	// key), so collisions are judged on slugs.
	const slug = (name: string) => slugifySetName(name);
	const used = new Set(payload.collections.map((c) => slug(c.name)));
	const renamed = added.map((c) => {
		// The collection key; without one (some REST data), its ID's
		// alphanumerics, so the tag stays a word import can recognize.
		const key = String(c.key ?? c.id).replace(/^VariableCollectionId:/, "").replace(/[^0-9a-z]/gi, "").toLowerCase();
		for (const len of [6, 12, key.length]) {
			// A tag import can recognize contains a digit (LIBRARY_SET_PATH):
			// a slice without one lengthens, like a taken name.
			if (len < key.length && !/\d/.test(key.slice(0, len))) continue;
			const name = `${c.name} (${key.slice(0, len)})`;
			if (!used.has(slug(name))) {
				used.add(slug(name));
				return { ...c, name };
			}
		}
		// Every tag taken (or none recognizable): the full key, numbered until
		// unique, so no two library sets share a name.
		let name = `${c.name} (${key})`;
		for (let n = 2; used.has(slug(name)); n++) name = `${c.name} (${key}-${n})`;
		used.add(slug(name));
		return { ...c, name };
	});
	return {
		...payload,
		collections: [...payload.collections, ...renamed],
		variables: [...payload.variables, ...lib.variables.filter((v) => !localVariables.has(v.id))],
	};
}

/**
 * A payload that already lists remote (library) collections next to the
 * file's own, as Figma's REST API does: treat those as library collections
 * (flagged and tagged, as a library read would add them), so DTCG marks them
 * and import never creates them. A payload without remote collections is
 * returned as is.
 */
export function withRemoteAsLibrary<P extends { collections: any[]; variables: any[] }>(payload: P): P {
	// Already library-flagged ones (a payload this ran on) stay as they are.
	const remote = payload.collections.filter((c) => c.remote && !c.library);
	// A remote variable whose collection isn't listed keeps its value when its
	// collection can be described from what the variables give (their mode
	// IDs), so they land in a library set instead of looking local.
	const listed = new Set(payload.collections.map((c) => c.id));
	const orphanCollections = new Map<string, { id: string; name: string; modes: Array<{ modeId: string; name: string }>; variableIds: string[]; remote: true }>();
	for (const v of payload.variables) {
		if (!v.remote || listed.has(v.variableCollectionId)) continue;
		let c = orphanCollections.get(v.variableCollectionId);
		if (!c) {
			c = { id: v.variableCollectionId, name: "library", modes: [], variableIds: [], remote: true };
			orphanCollections.set(v.variableCollectionId, c);
		}
		c.variableIds.push(v.id);
		for (const modeId of Object.keys(v.valuesByMode ?? {})) {
			if (!c.modes.some((m) => m.modeId === modeId)) c.modes.push({ modeId, name: modeId });
		}
	}
	// With one mode there's nothing to choose. With several, their names are
	// unknown (only IDs), so no mode could be matched by name: those variables
	// are left out, and references to them are skipped with a comment rather
	// than given another mode's value.
	const unnamed = new Set<string>();
	for (const c of orphanCollections.values()) if (c.modes.length > 1) unnamed.add(c.id);
	const standIns = [...orphanCollections.values()].filter((c) => !unnamed.has(c.id));
	if (unnamed.size > 0) {
		payload = { ...payload, variables: payload.variables.filter((v) => !unnamed.has(v.variableCollectionId)) };
	}
	if (standIns.length > 0) {
		payload = { ...payload, collections: [...payload.collections, ...standIns] };
		remote.push(...standIns);
	}
	if (remote.length === 0) return payload;
	const remoteIds = new Set(remote.map((c) => c.id));
	const local = {
		...payload,
		collections: payload.collections.filter((c) => !remoteIds.has(c.id)),
		variables: payload.variables.filter((v) => !remoteIds.has(v.variableCollectionId)),
	};
	return withLibraryVariables(local, {
		collections: remote.map((c) => ({ ...c, library: { collectionKey: c.key ?? c.id } })),
		variables: payload.variables.filter((v) => remoteIds.has(v.variableCollectionId)),
		missing: [],
		truncated: false,
	});
}

/** One-line summary for an export's warnings. */
export function describeLibraryFetch(lib: LibraryVariables, opts: { summary?: boolean } = {}): string[] {
	const out: string[] = [];
	if (lib.variables.length > 0 && opts.summary !== false) {
		// Name them once each; same-named collections from different libraries are counted.
		const counts = new Map<string, number>();
		for (const c of lib.collections) counts.set(c.name, (counts.get(c.name) ?? 0) + 1);
		const names = [...counts].map(([name, n]) => (n > 1 ? `"${name}" ×${n}` : `"${name}"`));
		out.push(
			`Included ${lib.variables.length} variable${lib.variables.length === 1 ? "" : "s"} from ${lib.collections.length} library collection${lib.collections.length === 1 ? "" : "s"} (${names.slice(0, 6).join(", ")}${names.length > 6 ? ", …" : ""}) so references to them resolve. Single-file DTCG carries them as library sets (never created by figma_import_tokens), split DTCG keeps the self-contained library references, and other formats get their values.`,
		);
	}
	// A library variable's ID has its library's key (VariableID:<key>/<id>); a
	// missing local-form ID is a variable deleted from this file.
	const missingLibrary = lib.missing.filter(isLibraryVariableId);
	const missingLocal = lib.missing.length - missingLibrary.length;
	if (missingLibrary.length > 0) {
		out.push(
			`${missingLibrary.length} referenced librar${missingLibrary.length === 1 ? "y variable" : "y variables"} couldn't be read (deleted, or in a library this file can't access); references to ${missingLibrary.length === 1 ? "it" : "them"} stay unresolved.`,
		);
	}
	if (missingLocal > 0) {
		out.push(
			`${missingLocal} alias target${missingLocal === 1 ? " is a variable" : "s are variables"} deleted from this file; references to ${missingLocal === 1 ? "it" : "them"} stay unresolved.`,
		);
	}
	const local = lib.local ?? [];
	if (local.length > 0) {
		out.push(
			`${local.length} alias target${local.length === 1 ? " is a variable" : "s are variables"} in this file that ${local.length === 1 ? "wasn't" : "weren't"} in the variables read (created since the Desktop Bridge plugin read them?). Reopen the plugin and export again to include ${local.length === 1 ? "it" : "them"}.`,
		);
	}
	if (lib.truncated) {
		const unread = lib.unread?.length ?? 0;
		out.push(
			`Stopped reading library variables at ${LIBRARY_VARIABLE_LIMIT}; ${unread > 0 ? `${unread} referenced variable${unread === 1 ? " wasn't" : "s weren't"} read, so references to ${unread === 1 ? "it" : "them"} stay unresolved` : "some references may stay unresolved"}.`,
		);
	}
	return out;
}

export function isLibrarySet(set: TokenSet): boolean {
	return !!set.meta?.library;
}

/** The document without its library sets. */
export function withoutLibrarySets(doc: TokenDocument): TokenDocument {
	return doc.sets.some(isLibrarySet) ? { ...doc, sets: doc.sets.filter((s) => !isLibrarySet(s)) } : doc;
}

/**
 * For formats that don't carry library sets: replace every reference that
 * lands in a library token with the value it resolves to in that mode, then
 * drop the library sets. Each Figma mode can alias a different library
 * collection (a light palette, a dark one); within a collection the value
 * comes from the mode with the same name as the token's (ignoring case),
 * else its first mode. (Figma uses the mode a layer sets for that
 * collection, else its default, which a token file can't encode.) Returns
 * how many values were written and how many couldn't be resolved.
 */
export function inlineLibraryReferences(doc: TokenDocument): { doc: TokenDocument; unresolved: number } {
	if (!doc.sets.some(isLibrarySet)) return { doc, unresolved: 0 };
	const lib = libraryContext(doc);
	let unresolved = 0;
	// The value a reference into a library resolves to, or the opaque library
	// sentinel (formatters skip it with a comment, as before) when it can't.
	const replace = (reference: string, mode: string, fromSet: string): TokenValue => {
		// One walk gives the value or, when it fails, the variable the chain
		// broke at (named in the skip comment, not the first one it reached).
		const r = lib.walk(reference, mode, fromSet);
		if ("value" in r) {
			return { literal: r.value.literal, ...(r.value.rawColor ? { rawColor: r.value.rawColor } : {}) };
		}
		unresolved++;
		return { reference: r.brokenAt };
	};
	const sets = doc.sets.filter((s) => !isLibrarySet(s)).map((set) => ({
		...set,
		tokens: set.tokens.map((token) => {
			let changed = false;
			const values: Record<string, TokenValue> = {};
			for (const [mode, value] of Object.entries(token.values)) {
				let next = value;
				if (value.composed) {
					// Composed first: a composed value may also carry a top-level
					// reference (the converter's fallback when it couldn't resolve).
					const c = value.composed;
					const colorRef = "reference" in c.color && lib.isLibraryRef(c.color.reference) ? c.color.reference : null;
					const opacityRef = "reference" in c.opacity && lib.isLibraryRef(c.opacity.reference) ? c.opacity.reference : null;
					if (colorRef || opacityRef) {
						// Each library part becomes its value, or the opaque form
						// naming the variable it couldn't be resolved through.
						const resolvePart = (ref: string): { literal: unknown } | { reference: string } => {
							const w = lib.walk(ref, mode, set.name);
							if ("value" in w && w.value.literal !== undefined) return { literal: w.value.literal };
							return { reference: "brokenAt" in w ? w.brokenAt : lib.sentinel(ref) };
						};
						let color = c.color;
						if (colorRef) {
							const r = resolvePart(colorRef);
							color = "literal" in r ? { literal: String(r.literal) } : r;
						}
						let opacity = c.opacity;
						if (opacityRef) {
							const r = resolvePart(opacityRef);
							opacity = "literal" in r && typeof r.literal === "number" ? { literal: r.literal } : { reference: "reference" in r ? r.reference : lib.sentinel(opacityRef) };
						}
						const parts = { ...c, color, opacity };
						const failed = opaquePart(parts);
						if (value.literal !== undefined) {
							// Figma resolved this color: it's written as that color (a part
							// left opaque is answered with it by the formatters).
							next = { ...value, composed: parts };
						} else if (failed) {
							// Writing the color without a part would be wrong: skip it,
							// naming the variable that couldn't be read.
							unresolved++;
							next = { reference: failed.startsWith("{") ? failed : `{${failed}}` };
						} else {
							// Every part resolved where the converter couldn't: write the
							// color it renders too, so formats that need one value have it.
							// A part that's a local reference (an opacity variable in this
							// file) is resolved for that color; the parts keep it.
							const local = <P extends { literal: unknown } | { reference: string }>(p: P): P | { literal: unknown } => {
								if (!("reference" in p)) return p;
								const w = lib.walk(p.reference, mode, set.name);
								return "value" in w && w.value.literal !== undefined ? { literal: w.value.literal } : p;
							};
							const resolvedParts = { ...parts, color: local(parts.color) as typeof parts.color, opacity: local(parts.opacity) as typeof parts.opacity };
							const literal = composedLiteral(resolvedParts);
							if (literal.literal === undefined) {
								// No color to write (a part that doesn't resolve to a hex color
								// or a number): skip it, as formats that need one value can't
								// write it, rather than leave it with neither.
								unresolved++;
								next = { reference: lib.sentinel((colorRef ?? opacityRef)!) };
							} else {
								const { reference: _fallbackRef, ...rest } = value;
								// From the color as resolved (a local part whose chain runs into
								// a library has no colorOpaque from the converter), so formats
								// fall back to the literal where Figma ignores the opacity.
								const opaque = colorPartOpaque(resolvedParts);
								next = { ...rest, composed: opaque === undefined ? parts : { ...parts, colorOpaque: opaque }, ...literal };
							}
						}
					}
				} else if (value.reference && lib.isLibraryRef(value.reference)) {
					next = replace(value.reference, mode, set.name);
				}
				if (next !== value) changed = true;
				values[mode] = next;
			}
			return changed ? { ...token, values } : token;
		}),
	}));
	return { doc: { ...doc, sets }, unresolved };
}

/** The color a composed value with literal parts renders (as the converter writes it), if it can be computed. */
function composedLiteral(c: NonNullable<TokenValue["composed"]>): Pick<TokenValue, "literal" | "rawColor"> {
	if (!("literal" in c.color) || !("literal" in c.opacity) || typeof c.opacity.literal !== "number") return {};
	const rgba = hexToRawRgba(String(c.color.literal));
	if (!rgba) return {};
	const a = composedAlpha(rgba.a < 1 ? rgba.a : undefined, c.opacity.literal);
	return { literal: rgbaToHex({ ...rgba, a }), rawColor: { r: rgba.r, g: rgba.g, b: rgba.b, a } };
}

/** Whether a composed color's color part is opaque (formatters then apply the opacity), as the converter records it. */
function colorPartOpaque(c: NonNullable<TokenValue["composed"]>): boolean | undefined {
	if (!("literal" in c.color)) return undefined;
	const rgba = hexToRawRgba(String(c.color.literal));
	return rgba ? rgba.a >= 1 : undefined;
}

/** A composed color's part that's in the opaque library form, if any. */
function opaquePart(c: NonNullable<TokenValue["composed"]>): string | undefined {
	return [c.color, c.opacity].map((p) => ("reference" in p ? p.reference : undefined)).find((r) => isOpaqueLibraryRef(r));
}

/**
 * The opaque library reference a value is written as, if any: its own
 * reference, or (when it has none) the opaque part of a composed color the
 * converter couldn't resolve (no literal).
 */
function opaqueRefOf(v: TokenValue | undefined): string | undefined {
	if (!v) return undefined;
	const r = v.reference ?? (v.composed && v.literal === undefined ? opaquePart(v.composed) : undefined);
	return isOpaqueLibraryRef(r) ? r : undefined;
}

/**
 * Lookups over a document's library sets: whether a reference lands in one,
 * what it resolves to, and its opaque `{__library:<variableId>}` form.
 *
 * Resolution follows the chain and picks, in each collection, the mode of
 * the same name (ignoring case) or else the collection's first mode, which
 * is what Figma shows when nothing sets a mode for that collection.
 */
// libraryContext per document, built once (documents are never mutated):
// import asks for the same Figma document's context several times.
const libraryContexts = new WeakMap<TokenDocument, ReturnType<typeof buildLibraryContext>>();
function libraryContext(doc: TokenDocument) {
	let ctx = libraryContexts.get(doc);
	if (!ctx) libraryContexts.set(doc, (ctx = buildLibraryContext(doc)));
	return ctx;
}

function buildLibraryContext(doc: TokenDocument) {
	// Export always tags library set names, so they don't collide with local
	// sets. A hand-edited file can still give a library set a local set's
	// exact name; then the local set wins, so the two don't share one lookup
	// key and a reference resolves to the file's own token.
	// Compared by slug, as lookups key sets ("Primitives (a1b2c3)" and
	// "primitives (a1b2c3)" are one key).
	const localNames = new Set(doc.sets.filter((s) => !isLibrarySet(s)).map((s) => slugifySetName(s.name)));
	const visible = doc.sets.filter((s) => !isLibrarySet(s) || !localNames.has(slugifySetName(s.name)));
	if (visible.length !== doc.sets.length) doc = { ...doc, sets: visible };
	const lookup = buildTokenLookup(doc);
	const librarySetNames = new Set(doc.sets.filter(isLibrarySet).map((s) => s.name));
	const setModes = new Map(doc.sets.map((s) => [s.name, s.modes]));
	const entry = (reference: string) => lookup.get(bareReference(reference));
	// Only a reference qualified with the library set's name: exports always
	// write them that way, and a bare path ({color.blue.500}) may mean a
	// local variable the file doesn't hold, which must not become the
	// library's variable just because only the library set has that path.
	// Each library set's name as references write it (computed once).
	const librarySlugs = new Map([...librarySetNames].map((n) => [n, slugifySetName(n)]));
	const isLibraryRef = (reference: string | undefined): reference is string => {
		if (!reference) return false;
		const e = entry(reference);
		return !!e && librarySetNames.has(e.setName) && bareReference(reference).startsWith(`${librarySlugs.get(e.setName)}.`);
	};
	// The value a reference resolves to, or what stopped it: the opaque
	// reference the chain ran into, else the last token it reached.
	const walk = (reference: string, startMode: string, fromSet?: string): { value: TokenValue } | { brokenAt: string } => {
		let ref = reference;
		let last = reference;
		const fail = () => ({ brokenAt: isOpaqueLibraryRef(ref) ? ref : sentinel(last) });
		// Each hop continues in the mode chosen for the previous one, as the
		// converter resolves composed colors (figma-converter.ts), so a plain
		// alias and a composed color over the same chain agree. A set the chain
		// has been through keeps its mode (the converter's ChainModes): a chain
		// that leaves a set and comes back returns in the mode it left in.
		let mode = startMode;
		const kept = new Map<string, string>();
		if (fromSet !== undefined) kept.set(fromSet, startMode);
		const seen = new Set<string>();
		for (let hop = 0; hop < 64; hop++) {
			const key = bareReference(ref);
			if (seen.has(key)) return fail();
			seen.add(key);
			const e = lookup.get(key);
			if (!e) return fail();
			last = ref;
			const modes = setModes.get(e.setName) ?? [];
			// The converter's rule (pickAliasMode): same name, ignoring case in a
			// library set, else the set's first mode.
			const before = kept.get(e.setName);
			const picked =
				(before !== undefined && e.token.values[before] !== undefined ? before : undefined) ??
				pickAliasMode(modes, mode, librarySetNames.has(e.setName), (m) => e.token.values[m] !== undefined) ??
				Object.keys(e.token.values)[0];
			const v = picked !== undefined ? e.token.values[picked] : undefined;
			if (!v) return fail();
			mode = picked!;
			if (!kept.has(e.setName)) kept.set(e.setName, mode);
			// A composed color (color at an opacity) renders as its literal; one
			// the converter couldn't resolve carries no literal and a reference
			// to just its color part, which would drop the opacity.
			if (v.composed) {
				if (v.literal !== undefined) return { value: { literal: v.literal, ...(v.rawColor ? { rawColor: v.rawColor } : {}) } };
				return { brokenAt: opaquePart(v.composed) ?? sentinel(last) };
			}
			if (v.reference) {
				ref = v.reference;
				continue;
			}
			return v.literal === undefined ? fail() : { value: v };
		}
		return fail();
	};
	const sentinel = (reference: string): string => {
		const id = entry(reference)?.token.extensions?.[FIGMA_MCP_EXTENSION_KEY]?.variableId;
		return typeof id === "string" ? `{__library:${id}}` : "{unknown}";
	};
	const exists = (reference: string): boolean => !!entry(reference);
	return { isLibraryRef, walk, sentinel, exists };
}

/**
 * Every reference that lands in a library set, rewritten to the opaque
 * `{__library:<variableId>}` form. Import compares both sides this way, so a
 * reference reads the same whether a file wrote it as a library set path
 * (this export), a differently tagged set path (a scoped export), or the
 * opaque form (exports before this, or libraryTokens: "skip").
 */
export function canonicalizeLibraryReferences(doc: TokenDocument, context?: TokenDocument): TokenDocument {
	// Library sets from `context` (the live Figma side, on import) count too:
	// a token file can refer to library sets it doesn't contain (DTCG split by
	// mode, or a $extensions record such as a composed color's).
	const own = new Set(doc.sets.map((s) => s.name));
	const extra = context ? context.sets.filter((s) => isLibrarySet(s) && !own.has(s.name)) : [];
	if (!doc.sets.some(isLibrarySet) && extra.length === 0) return doc;
	const lib = libraryContext(extra.length ? { ...doc, sets: [...doc.sets, ...extra] } : doc);
	const contextLib = context ? libraryContext(context) : null;
	// The library variable's ID: from the document's own library set, else
	// from the context's (a hand-edited file's library token may have lost its
	// recorded ID). Without an ID anywhere, the reference is left as written
	// rather than turned into an unmatchable {unknown}.
	// A reference into a library set: the document's own, or (token by token)
	// the context's, so a file holding only part of a library set still maps
	// references to the tokens it left out.
	const isRef = (reference: string | undefined): reference is string =>
		lib.isLibraryRef(reference) || !!contextLib?.isLibraryRef(reference);
	const canon = (reference: string): string => {
		const own = lib.isLibraryRef(reference) ? lib.sentinel(reference) : "{unknown}";
		if (own !== "{unknown}") return own;
		const fromContext = contextLib?.isLibraryRef(reference) ? contextLib.sentinel(reference) : "{unknown}";
		return fromContext !== "{unknown}" ? fromContext : reference;
	};
	const canonValue = (value: TokenValue): TokenValue => {
		// Composed first: a composed value can also carry a top-level reference
		// (the converter's fallback), and its parts need the same treatment.
		if (!value.composed && value.reference && isRef(value.reference)) return { ...value, reference: canon(value.reference) };
		if (value.composed) {
			const c = value.composed;
			const color = "reference" in c.color && isRef(c.color.reference) ? { reference: canon(c.color.reference) } : c.color;
			const opacity = "reference" in c.opacity && isRef(c.opacity.reference) ? { reference: canon(c.opacity.reference) } : c.opacity;
			const reference = value.reference && isRef(value.reference) ? canon(value.reference) : value.reference;
			if (color !== c.color || opacity !== c.opacity || reference !== value.reference) {
				return { ...value, ...(reference !== undefined ? { reference } : {}), composed: { ...c, color, opacity } };
			}
		}
		return value;
	};
	// $extensions records that hold references too: the composed-color record
	// (the DTCG parser rebuilds composed values from it) and lastSyncedValue.
	const canonExtensions = (ext: Token["extensions"]): Token["extensions"] => {
		const mcp = ext?.[FIGMA_MCP_EXTENSION_KEY] as Record<string, any> | undefined;
		if (!mcp) return ext;
		let changed = false;
		const out: Record<string, any> = { ...mcp };
		if (mcp.composedColor && typeof mcp.composedColor === "object") {
			const cc: Record<string, any> = {};
			for (const [mode, part] of Object.entries(mcp.composedColor as Record<string, any>)) {
				const color = typeof part?.color === "string" ? canon(part.color) : part?.color;
				const opacity = typeof part?.opacity === "string" ? canon(part.opacity) : part?.opacity;
				if (color !== part?.color || opacity !== part?.opacity) changed = true;
				cc[mode] = { ...part, color, opacity };
			}
			out.composedColor = cc;
		}
		if (mcp.lastSyncedValue && typeof mcp.lastSyncedValue === "object") {
			const ls: Record<string, any> = {};
			for (const [mode, v] of Object.entries(mcp.lastSyncedValue as Record<string, TokenValue>)) {
				const nv = v && typeof v === "object" ? canonValue(v) : v;
				if (nv !== v) changed = true;
				ls[mode] = nv;
			}
			out.lastSyncedValue = ls;
		}
		return changed ? { ...ext, [FIGMA_MCP_EXTENSION_KEY]: out } : ext;
	};
	return {
		...doc,
		sets: doc.sets.map((set) =>
			isLibrarySet(set)
				? set
				: {
						...set,
						tokens: set.tokens.map((token) => {
							let changed = false;
							const values: Record<string, TokenValue> = {};
							for (const [mode, value] of Object.entries(token.values)) {
								const next = canonValue(value);
								if (next !== value) changed = true;
								values[mode] = next;
							}
							const extensions = canonExtensions(token.extensions);
							if (extensions !== token.extensions) changed = true;
							return changed ? { ...token, values, extensions } : token;
						}),
					},
		),
	};
}

/**
 * The document a formatter should get when the payload included library
 * variables:
 *   - DTCG keeps the library sets (one file, every mode).
 *   - DTCG split per mode can't hold a library's own modes ("default"), so
 *     it keeps the opaque {__library:<id>} references instead — DTCG files
 *     are imported as written, and a value there would replace Figma's alias.
 *   - Every other format gets the referenced values in place.
 */
export function documentForFormat(
	doc: TokenDocument,
	format: string,
	opts: FormatDocumentOptions = {},
): { doc: TokenDocument; unresolved: number } {
	const kind = formatDocumentKind(format, opts);
	// The one cache: documents of the same kind are the same (documents are
	// never mutated), so an export emitting several formats builds each once.
	let byKind = documentsByKind.get(doc);
	if (!byKind) documentsByKind.set(doc, (byKind = new Map()));
	let out = byKind.get(kind);
	if (!out) {
		if (kind === "dtcg") out = doc;
		else if (kind === "dtcg-split") out = withoutLibrarySets(canonicalizeLibraryReferences(doc));
		else {
			let inlined = byKind.get("inlined");
			if (!inlined) byKind.set("inlined", (inlined = inlineLibraryReferences(doc).doc));
			out = skipReferencesToUnresolved(inlined, {
				primaryModeMatters: kind !== "values:mode",
				...(kind === "values:written" || kind === "values:written-per-set"
					? { primaryOf: styleDictionaryWrittenMode(inlined, kind === "values:written-per-set") }
					: {}),
			}).doc;
		}
		byKind.set(kind, out);
	}
	if (kind === "dtcg" || kind === "dtcg-split") return { doc: out, unresolved: 0 };
	// Every value this format skips: ones that couldn't be resolved, ones
	// already in the opaque form (a failed read, "skip"), and the references
	// to either, in the modes the format writes.
	return { doc: out, unresolved: countOpaqueValues(out, writtenModeOf(format, opts, out)) };
}

const documentsByKind = new WeakMap<TokenDocument, Map<string, TokenDocument>>();

/**
 * For a format that writes one mode per token, that mode; undefined when
 * every mode is written. Single-file Style Dictionary picks one across all
 * sets (split by mode, each file writes its own, so all count); Tailwind v3
 * writes each set's primary mode and has no per-mode split.
 */
function writtenModeOf(
	format: string,
	opts: FormatDocumentOptions,
	doc: TokenDocument,
): ((setName: string, token: Token) => string | undefined) | undefined {
	// Tailwind v3 writes each set's primary mode, split or not.
	if (format === "tailwind-v3") {
		const primaryBySet = new Map(doc.sets.map((s) => [s.name, s.modes.length ? pickPrimaryMode(s.modes) : undefined]));
		return (setName, token) => {
			const m = primaryBySet.get(setName);
			return m !== undefined && token.values[m] ? m : undefined;
		};
	}
	if (opts.splitByMode) return undefined;
	if (format === "style-dictionary-v3") return styleDictionaryWrittenMode(doc, !!opts.splitByCollection);
	return undefined;
}

/**
 * Where a format marks a value it skipped: a comment in CSS, Tailwind v4 and
 * SCSS; null in JSON and TypeScript; left out of the rest. For warnings and
 * the Token Browser's message.
 */
export function skippedWhere(format: string): string {
	if (format === "css-vars" || format === "tailwind-v4" || format === "scss") return "see the comments in the file";
	if (format === "json-flat" || format === "json-nested" || format === "ts-module") return "they're written as null";
	return "they're left out of the file";
}

/** Values written in the opaque library form, which formatters skip (only the written mode, when given). */
function countOpaqueValues(doc: TokenDocument, writtenMode?: (setName: string, token: Token) => string | undefined): number {
	let n = 0;
	for (const set of doc.sets) {
		for (const token of set.tokens) {
			if (writtenMode) {
				const m = writtenMode(set.name, token);
				if (m !== undefined && opaqueRefOf(token.values[m])) n++;
				continue;
			}
			for (const v of Object.values(token.values)) if (opaqueRefOf(v)) n++;
		}
	}
	return n;
}


export type FormatDocumentOptions = { splitByMode?: boolean; splitByCollection?: boolean; resolveAliases?: boolean };

/**
 * Which document documentForFormat gives a format; outputs of the same kind
 * get the same document, and only "dtcg-split" needs no library values.
 *   - "dtcg": single-file DTCG, with the library sets.
 *   - "dtcg-split": split DTCG. Each file must stand on its own (a theme file
 *     imported alone, or a per-mode file that can't hold a library's own
 *     modes), so references take the {__library:<id>} form. resolveAliases
 *     doesn't change this: the DTCG writer keeps every alias as a reference,
 *     and flattening only the library ones would make import replace those
 *     aliases with values.
 *   - "values:mode": values in place, a reference needing only its target's
 *     value in the same mode (most formats).
 *   - "values:primary": values in place, a reference needing its target's
 *     primary-mode value too (SCSS; see primaryModeMatters).
 *   - "values:written" / "values:written-per-set": values in place, a
 *     reference needing the target's value in the one mode the output writes
 *     for it (Style Dictionary in one file, or split by collection).
 */
export function formatDocumentKind(
	format: string,
	opts: FormatDocumentOptions = {},
): "dtcg" | "dtcg-split" | "values:mode" | "values:primary" | "values:written" | "values:written-per-set" {
	if (format === "dtcg") return opts.splitByMode || opts.splitByCollection ? "dtcg-split" : "dtcg";
	// Style Dictionary in one file writes each token's value in one mode,
	// chosen across every set's modes together (style-dictionary-v3.ts).
	if (format === "style-dictionary-v3" && !opts.splitByMode) return opts.splitByCollection ? "values:written-per-set" : "values:written";
	// Split by mode, each file holds one mode and references within it.
	return primaryModeMatters(format) && !opts.splitByMode ? "values:primary" : "values:mode";
}

/**
 * The mode Style Dictionary writes for each token (renderSdJson): the primary
 * of the file's modes, else the token's first mode in that order. One file
 * holds every set's modes together; split by collection, each set's own.
 */
function styleDictionaryWrittenMode(doc: TokenDocument, perSet = false): (setName: string, token: Token) => string | undefined {
	const all: string[] = [];
	for (const set of doc.sets) for (const m of set.modes) if (!all.includes(m)) all.push(m);
	const setModes = new Map(doc.sets.map((s) => [s.name, s.modes]));
	return (setName, token) => styleDictionaryValueMode(perSet ? (setModes.get(setName) ?? []) : all, token);
}

/**
 * Whether a format's references point at the target's primary-mode value
 * from every mode: SCSS's $token (one variable per token, with other modes in
 * a map) and Style Dictionary's {token} (primary mode only). Other formats
 * resolve or reference each mode's own value: CSS and Tailwind v4 define each
 * mode in its own block, Tokens Studio and split DTCG write a file per mode,
 * and JSON, TypeScript and Tailwind v3 resolve each mode's chain.
 */
export function primaryModeMatters(format: string): boolean {
	return format === "scss" || format === "style-dictionary-v3";
}

/**
 * A value that leads to an unresolvable library reference can't be written,
 * and neither can anything that references it: give those the same opaque
 * form, so formatters skip them with a comment instead of emitting a
 * reference (var(--x), $x, {x}) to a token the output doesn't define.
 * Applies to files without library sets too ("skip" exports, failed reads).
 *
 * One rule decides what's skipped, computed to a fixed point over every
 * (token, mode):
 *   - a reference is skipped when it's opaque, or its target is skipped in
 *     the mode the output uses: the same mode, the target's only value, or
 *     (no matching mode) any of its modes; with primaryModeMatters, also the
 *     target's primary mode (SCSS's $token, Style Dictionary's {token});
 *   - a composed color without a literal is skipped when a part is;
 *   - a composed color with a literal is written as that literal: a skipped
 *     part takes the opaque form, which formatters answer with the literal.
 */
export function skipReferencesToUnresolved(
	doc: TokenDocument,
	opts: {
		primaryModeMatters?: boolean;
		/**
		 * For a format that writes one value per token (Style Dictionary): the
		 * mode it writes. A reference then depends on that value alone.
		 */
		primaryOf?: (setName: string, token: Token) => string | undefined;
	} = {},
): { doc: TokenDocument; skipped: number } {
	// Nothing opaque anywhere (most files): nothing to skip.
	const anyOpaque = doc.sets.some((s) =>
		s.tokens.some((t) =>
			Object.values(t.values).some(
				(v) => isOpaqueLibraryRef(v.reference) || (v.composed !== undefined && opaquePart(v.composed) !== undefined),
			),
		),
	);
	if (!anyOpaque) return { doc, skipped: 0 };
	const lookup = buildTokenLookup(doc);
	const setModes = new Map(doc.sets.map((s) => [s.name, s.modes]));
	// token → mode → the opaque reference it's skipped for.
	const skippedBy = new Map<Token, Map<string, string>>();
	const cause = (token: Token, mode: string) => skippedBy.get(token)?.get(mode);
	const mark = (token: Token, mode: string, why: string) => {
		let m = skippedBy.get(token);
		if (!m) skippedBy.set(token, (m = new Map()));
		m.set(mode, why);
	};
	// Why a reference (in a value of the given mode) is skipped, if it is.
	const refSkipped = (reference: string | undefined, mode: string): string | undefined => {
		if (!reference) return undefined;
		if (isOpaqueLibraryRef(reference)) return reference;
		const e = lookup.get(bareReference(reference));
		if (!e) return undefined;
		const t = e.token;
		// A format that writes one mode per token (Style Dictionary) references
		// that value from every mode: only it matters.
		if (opts.primaryOf) {
			const written = opts.primaryOf(e.setName, t);
			return written !== undefined ? cause(t, written) : undefined;
		}
		if (opts.primaryModeMatters) {
			const modes = setModes.get(e.setName);
			const primary = modes?.length ? pickPrimaryMode(modes) : undefined;
			if (primary !== undefined && primary !== mode && t.values[primary] !== undefined) {
				const why = cause(t, primary);
				if (why) return why;
			}
		}
		if (t.values[mode] !== undefined) return cause(t, mode);
		const modes = Object.keys(t.values);
		if (modes.length === 1) return cause(t, modes[0]);
		// No matching mode: the output references the target in every mode.
		for (const m of modes) {
			const why = cause(t, m);
			if (why) return why;
		}
		return undefined;
	};
	const partRef = (p: { reference: string } | { literal: unknown } | any): string | undefined =>
		p && "reference" in p ? p.reference : undefined;
	const valueSkipped = (v: TokenValue, mode: string): string | undefined => {
		if (v.composed) {
			if (v.literal !== undefined) return undefined;
			return refSkipped(partRef(v.composed.color), mode) ?? refSkipped(partRef(v.composed.opacity), mode);
		}
		return refSkipped(v.reference, mode);
	};
	// Fixed point by worklist: check every value once, then, whenever a
	// token gains a skipped mode, re-check only the values that reference it.
	// Pairs are only ever added, so it ends.
	const dependents = new Map<Token, Array<[Token, string, TokenValue]>>();
	const targetOf = (ref: string | undefined) => (ref && !isOpaqueLibraryRef(ref) ? lookup.get(bareReference(ref))?.token : undefined);
	const queue: Token[] = [];
	for (const set of doc.sets) {
		for (const token of set.tokens) {
			for (const [mode, v] of Object.entries(token.values)) {
				const refs = v.composed ? [partRef(v.composed.color), partRef(v.composed.opacity)] : [v.reference];
				for (const r of refs) {
					const target = targetOf(r);
					if (!target) continue;
					let list = dependents.get(target);
					if (!list) dependents.set(target, (list = []));
					list.push([token, mode, v]);
				}
				const why = valueSkipped(v, mode);
				if (why) {
					mark(token, mode, why);
					queue.push(token);
				}
			}
		}
	}
	while (queue.length > 0) {
		const target = queue.pop()!;
		for (const [token, mode, v] of dependents.get(target) ?? []) {
			if (cause(token, mode)) continue;
			const why = valueSkipped(v, mode);
			if (why) {
				mark(token, mode, why);
				queue.push(token);
			}
		}
	}
	let skipped = 0;
	let any = false;
	const sets = doc.sets.map((set) => ({
		...set,
		tokens: set.tokens.map((token) => {
			let changed = false;
			const values: Record<string, TokenValue> = {};
			for (const [mode, value] of Object.entries(token.values)) {
				let next = value;
				const why = cause(token, mode);
				if (why) {
					if (!(value.reference && isOpaqueLibraryRef(value.reference) && !value.composed)) {
						next = { reference: why };
						skipped++;
					}
				} else if (value.composed && value.literal !== undefined) {
					// Written as its literal: a part leading to a skipped token takes
					// the opaque form, so formatters use the literal, not a reference.
					const c = value.composed;
					const colorWhy = isOpaqueLibraryRef(partRef(c.color)) ? undefined : refSkipped(partRef(c.color), mode);
					const opacityWhy = isOpaqueLibraryRef(partRef(c.opacity)) ? undefined : refSkipped(partRef(c.opacity), mode);
					if (colorWhy || opacityWhy) {
						next = {
							...value,
							composed: {
								...c,
								...(colorWhy ? { color: { reference: colorWhy } } : {}),
								...(opacityWhy ? { opacity: { reference: opacityWhy } } : {}),
							},
						};
					}
				}
				if (next !== value) changed = true;
				values[mode] = next;
			}
			if (changed) any = true;
			return changed ? { ...token, values } : token;
		}),
	}));
	return any ? { doc: { ...doc, sets }, skipped } : { doc, skipped: 0 };
}

/** Counts for a library read, for callers that report it (the Token Browser's toast). */
export interface LibrarySummary {
	/** Library variables the payload's aliases point at directly. */
	referenced: number;
	/** Library variables read, chains included. */
	included: number;
	/** Referenced variables that couldn't be read. */
	missing: number;
	/** The read itself failed. */
	failed: boolean;
}

/**
 * Read the library variables a payload's aliases point into and add them.
 * Shared by export, import and the Token Browser. Never throws: a failed
 * read leaves the payload as it was and says so in `warnings`.
 */
export async function resolveLibraryAliases<P extends { collections: any[]; variables: any[] }>(
	payload: P,
	read: (ids: string[], anchors: Anchor[]) => Promise<LibraryVariables>,
	opts: { collectionIds?: string[]; modes?: string[] | "all" } = {},
): Promise<{ payload: P; warnings: string[]; problems: string[]; summary: LibrarySummary }> {
	// Every caller shares this: library collections a payload already lists
	// (Figma's REST API includes them) become library sets first. Remote
	// variables listed without their collection are read like any library
	// alias, so they get their real collection and mode names; any the read
	// doesn't return keep the value they came with (withRemoteAsLibrary's
	// stand-in collection).
	const listed = new Set(payload.collections.map((c) => c.id));
	const orphans = payload.variables.filter((v) => v.remote && !listed.has(v.variableCollectionId));
	const orphanIds = new Set(orphans.map((v) => v.id));
	const original = payload;
	const withStandIns = () => withRemoteAsLibrary(original);
	const base = orphans.length > 0
		? withRemoteAsLibrary({ ...payload, variables: payload.variables.filter((v) => !orphanIds.has(v.id)) })
		: withRemoteAsLibrary(payload);
	const ids = unknownAliasIds(base, opts.collectionIds, opts.modes);
	if (ids.length === 0) {
		return { payload: withStandIns(), warnings: [], problems: [], summary: { referenced: 0, included: 0, missing: 0, failed: false } };
	}
	payload = base;
	// A few of the payload's own variables, so the read can check it runs in
	// their file (fetchLibraryVariables).
	// Spread across collections (the first variables of each, up to 10), so
	// one renamed group or a few deleted variables don't fail the check.
	const anchors: Anchor[] = [];
	const perCollection = new Map<string, number>();
	for (let round = 0; round < 10 && anchors.length < 10; round++) {
		let added = false;
		for (const v of payload.variables) {
			if (anchors.length >= 10) break;
			if (v.remote || typeof v.name !== "string" || (perCollection.get(v.variableCollectionId) ?? 0) !== round) continue;
			if (anchors.some((a) => a.id === v.id)) continue;
			anchors.push({ id: v.id, name: v.name });
			perCollection.set(v.variableCollectionId, round + 1);
			added = true;
		}
		if (!added) break;
	}
	try {
		let lib = await read(ids, anchors);
		let out = withLibraryVariables(payload, lib);
		if (orphans.length > 0) {
			// Remote variables the read didn't return keep the values they came with.
			const read = new Set(lib.variables.map((v) => v.id));
			const leftover = orphans.filter((v) => !read.has(v.id));
			if (leftover.length > 0) out = withRemoteAsLibrary({ ...out, variables: [...out.variables, ...leftover] });
			// Those it keeps (single-mode ones) aren't missing; a multi-mode one
			// it drops (no mode names to choose by) stays missing, so it's reported.
			const kept = new Set(out.variables.map((v: { id: string }) => v.id));
			lib = { ...lib, missing: lib.missing.filter((id) => !orphanIds.has(id) || !kept.has(id)) };
		}
		return {
			payload: out,
			warnings: describeLibraryFetch(lib),
			// Without the summary of what was included (for callers like import).
			problems: describeLibraryFetch(lib, { summary: false }),
			summary: { referenced: ids.filter(isLibraryVariableId).length, included: lib.variables.length, missing: lib.missing.filter(isLibraryVariableId).length, failed: false },
		};
	} catch (err) {
		// Library-form IDs are variables in other libraries; local-form ones were
		// deleted from this file (or created since its variables were read).
		const libraryIds = ids.filter(isLibraryVariableId).length;
		const what = libraryIds === ids.length ? "variables in other libraries" : libraryIds === 0 ? "variables not in this file's variables" : "variables in other libraries or not in this file";
		const failure = `${ids.length} reference${ids.length === 1 ? "" : "s"} to ${what} stayed unresolved: reading them failed (${err instanceof Error ? err.message : String(err)}).`;
		return {
			// Values the payload came with (REST's) are kept.
			payload: withStandIns(),
			summary: { referenced: libraryIds, included: 0, missing: libraryIds, failed: libraryIds > 0 },
			warnings: [failure],
			problems: [failure],
		};
	}
}

/**
 * A reference path into a library set, whose name ends in its key tag
 * ("name (a1b2c3)" → "name-a1b2c3"): 6 or more characters of the collection
 * key (or, without a key, of its ID), always with a digit (withLibraryVariables
 * lengthens a slice that has none), so a set named "Facade" or "Home facade"
 * isn't taken for one. A name with no ASCII characters slugs to the tag alone.
 */
const TAG = "(?=[0-9a-f]*\\d)[0-9a-f]{6,}";
// With withLibraryVariables' numbered fallback ("palette (<key>-2)") too.
const LIBRARY_SET_PATH = new RegExp(`^(?:[^.]*-)?${TAG}(?:-\\d+)?(\\.|$)`, "i");

/**
 * Whether import needs Figma's library variables to compare this token file:
 * is there a reference the file can't map to a library variable ID on its
 * own? That's a reference into one of its library sets on a token that lost
 * its recorded ID, or a reference that resolves nowhere in the file — it may
 * point at a library set the file doesn't contain (a split or hand-edited
 * file), unless it names one of the Figma file's own variables (`local`, a
 * partial import aliasing a collection it doesn't hold). Files written by
 * export resolve on their own (single-file DTCG carries its library sets
 * with IDs; split and "skip" exports hold the opaque form), so a typical
 * import skips the read.
 */
export function needsLibraryContext(doc: TokenDocument, local?: TokenDocument): boolean {
	const lib = libraryContext(doc);
	const localLookup = local ? buildTokenLookup(local) : null;
	// Set names of the Figma file's own collections: a reference into one of
	// them (a variable since deleted, say) isn't a library reference, however
	// its name ends.
	const localSets = new Set((local?.sets ?? []).filter((s) => !isLibrarySet(s)).map((s) => slugifySetName(s.name)));
	const needs = (reference: string | undefined): boolean => {
		if (!reference || isOpaqueLibraryRef(reference)) return false;
		if (localSets.has(bareReference(reference).split(".")[0])) return false;
		// A reference that resolves nowhere: a library reference only if it
		// points into a tagged library set ("palette-light-a1b2c3.blue.500"),
		// as export always names them; anything else (a typo, a local
		// collection outside the file) can't be mapped by reading libraries.
		if (!lib.exists(reference)) return LIBRARY_SET_PATH.test(bareReference(reference)) && !localLookup?.has(bareReference(reference));
		return lib.isLibraryRef(reference) && lib.sentinel(reference) === "{unknown}";
	};
	for (const set of doc.sets) {
		if (isLibrarySet(set)) continue;
		for (const token of set.tokens) {
			for (const value of Object.values(token.values)) {
				if (needs(value.reference)) return true;
				const c = value.composed;
				if (c && (("reference" in c.color && needs(c.color.reference)) || ("reference" in c.opacity && needs(c.opacity.reference)))) return true;
			}
		}
	}
	return false;
}

/**
 * Tokens in a token file's library sets that were added or changed after
 * export: no recorded library variable ID, or a value that differs from the
 * value recorded when it was exported (lastSyncedValue). Import never writes
 * library sets, so these are reported, not applied.
 */
export function libraryTokenEdits(doc: TokenDocument): string[] {
	const out: string[] = [];
	for (const set of doc.sets) {
		if (!isLibrarySet(set)) continue;
		for (const token of set.tokens) {
			const mcp = token.extensions?.[FIGMA_MCP_EXTENSION_KEY] as Record<string, any> | undefined;
			const synced = mcp?.lastSyncedValue as Record<string, TokenValue> | undefined;
			const changed =
				typeof mcp?.variableId !== "string" ||
				(synced !== undefined &&
					Object.entries(token.values).some(
						([mode, v]) =>
							JSON.stringify(canonicalizeTokenValueForComparison(v)) !==
							JSON.stringify(canonicalizeTokenValueForComparison(synced[mode])),
					));
			if (changed) out.push(`${set.name}/${token.path.join("/")}`);
		}
	}
	return out;
}

/**
 * Whether a warning is about variables from other libraries: the read's own
 * summaries (describeLibraryFetch, resolveLibraryAliases; not its note on
 * alias targets that turned out to be this file's own variables), the
 * converter's unresolved-alias note, and the formatters' per-token skip
 * notes. Kept next to the messages it matches, so callers can count or group
 * them.
 */
export function isLibraryWarning(warning: string): boolean {
	// The converter's note on an alias it can't find: a library variable only
	// when the ID has a library's form (VariableID:<key>/<id>); a local ID is
	// a deleted local variable.
	// A note that names variable IDs is about a library only if one has a
	// library's form (VariableID:<key>/<id>); local IDs are deleted variables
	// (the converter's unknown-alias note, a formatter's skip note for them).
	const ids = warning.match(/VariableID:[^\s.,;)]+/g);
	if (ids) return ids.some(isLibraryVariableId);
	return /^Included \d+ variables? from \d+ library collection|referenced library variables? couldn't be read|variables in other libraries (?:or not in this file )?stayed unresolved|Stopped reading library variables|cross-library|\(variables from other libraries, or deleted ones\) couldn't be resolved|its (?:color|opacity) is a library variable|points at a variable outside this file \(likely a library\)/.test(
		warning,
	);
}
