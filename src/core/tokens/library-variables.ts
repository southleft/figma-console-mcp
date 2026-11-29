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
import { buildTokenLookup, resolveAliasChain } from "./alias-resolver.js";
import { canonicalizeTokenValueForComparison } from "./dialect.js";
import type { TokenDocument, TokenSet, TokenValue } from "./types.js";

/** Stop following chains past this many library variables (a guard, not a limit real files reach). */
export const LIBRARY_VARIABLE_LIMIT = 10000;

export interface LibraryVariables {
	/** Library collections, as the converter expects them, flagged `library`. */
	collections: any[];
	/** Library variables, flagged `remote`. */
	variables: any[];
	/** Referenced IDs Figma couldn't return (deleted, or a library the file can't read). */
	missing: string[];
	/** True when the chain walk stopped at LIBRARY_VARIABLE_LIMIT. */
	truncated: boolean;
}

function aliasTargets(value: unknown): string[] {
	if (!value || typeof value !== "object") return [];
	const v = value as Record<string, any>;
	if (v.type === "VARIABLE_ALIAS" && typeof v.id === "string") return [v.id];
	if ("color" in v && "opacity" in v) return [...aliasTargets(v.color), ...aliasTargets(v.opacity)];
	return [];
}

/**
 * Alias targets that aren't among the payload's variables. With
 * `collectionIds`, only variables in those collections count — so an export
 * fetches only what the collections it writes actually reference (not what
 * an excluded extended collection or an out-of-scope collection points at).
 */
export function unknownAliasIds(payload: { variables: any[]; collections?: any[] }, collectionIds?: string[]): string[] {
	const known = new Set(payload.variables.map((v) => v.id));
	const inScope = collectionIds?.length
		? new Set(collectionIds)
		: payload.collections
			? new Set(payload.collections.map((c) => c.id))
			: null;
	const unknown = new Set<string>();
	for (const v of payload.variables) {
		if (inScope && !inScope.has(v.variableCollectionId)) continue;
		for (const value of Object.values(v.valuesByMode ?? {})) {
			for (const id of aliasTargets(value)) if (!known.has(id)) unknown.add(id);
		}
	}
	return [...unknown];
}

/**
 * Plugin-side walk: read each referenced variable, follow its own aliases,
 * and read each collection once. Read-only.
 */
function libraryScript(ids: string[], limit: number): string {
	return `
const queue = ${JSON.stringify(ids)};
const seen = new Set(queue);
const variables = [];
const missing = [];
const collectionIds = new Set();
let truncated = false;
while (queue.length) {
	if (variables.length >= ${limit}) { truncated = true; break; }
	const id = queue.shift();
	const v = await figma.variables.getVariableByIdAsync(id);
	if (!v) { missing.push(id); continue; }
	const valuesByMode = {};
	for (const [modeId, val] of Object.entries(v.valuesByMode)) {
		valuesByMode[modeId] = val;
		const targets = [];
		if (val && val.type === 'VARIABLE_ALIAS') targets.push(val.id);
		else if (val && typeof val === 'object' && 'color' in val && 'opacity' in val) {
			for (const part of [val.color, val.opacity]) if (part && part.type === 'VARIABLE_ALIAS') targets.push(part.id);
		}
		for (const t of targets) if (!seen.has(t)) { seen.add(t); queue.push(t); }
	}
	collectionIds.add(v.variableCollectionId);
	variables.push({ id: v.id, name: v.name, key: v.key, resolvedType: v.resolvedType, variableCollectionId: v.variableCollectionId, description: v.description || '', scopes: v.scopes, valuesByMode, remote: true });
}
const collections = [];
for (const cid of collectionIds) {
	const c = await figma.variables.getVariableCollectionByIdAsync(cid);
	if (!c) continue;
	collections.push({ id: c.id, name: c.name, key: c.key, modes: c.modes, variableIds: variables.filter((v) => v.variableCollectionId === c.id).map((v) => v.id), library: { collectionKey: c.key } });
}
return { variables, collections, missing, truncated };
`;
}

/** Fetch the library variables behind `ids` (and the chains they alias) through the Desktop Bridge. */
export async function fetchLibraryVariables(
	connector: Pick<IFigmaConnector, "executeCodeViaUI">,
	ids: string[],
	fileKey?: string,
): Promise<LibraryVariables> {
	if (ids.length === 0) return { collections: [], variables: [], missing: [], truncated: false };
	const res = await connector.executeCodeViaUI(libraryScript(ids, LIBRARY_VARIABLE_LIMIT), 60000, fileKey);
	const out = res?.result;
	if (!res?.success || !out || !Array.isArray(out.variables)) {
		throw new Error(res?.error || "the plugin returned no library variables");
	}
	return {
		collections: Array.isArray(out.collections) ? out.collections : [],
		variables: out.variables,
		missing: Array.isArray(out.missing) ? out.missing : [],
		truncated: out.truncated === true,
	};
}

/**
 * The payload plus the library collections and variables (library ones never
 * duplicate local ones). Collection names become token set names, so a
 * library collection whose name is already taken — by a local collection or
 * another library's (two libraries can both have "base/color/light") — gets
 * a short tag from its key: "base/color/light (6df772)". Same input, same
 * names, so export and import agree.
 */
export function withLibraryVariables<P extends { collections: any[]; variables: any[] }>(payload: P, lib: LibraryVariables): P {
	const localCollections = new Set(payload.collections.map((c) => c.id));
	const localVariables = new Set(payload.variables.map((v) => v.id));
	const added = lib.collections
		.filter((c) => !localCollections.has(c.id))
		.sort((a, b) => String(a.key ?? a.id).localeCompare(String(b.key ?? b.id)));
	const nameCount = new Map<string, number>();
	for (const c of [...payload.collections, ...added]) nameCount.set(c.name, (nameCount.get(c.name) ?? 0) + 1);
	const taken = new Set(payload.collections.map((c) => c.name));
	const renamed = added.map((c) => {
		if ((nameCount.get(c.name) ?? 0) < 2 && !taken.has(c.name)) return c;
		const tag = String(c.key ?? c.id).replace(/^VariableCollectionId:/, "").slice(0, 6);
		return { ...c, name: `${c.name} (${tag})` };
	});
	return {
		...payload,
		collections: [...payload.collections, ...renamed],
		variables: [...payload.variables, ...lib.variables.filter((v) => !localVariables.has(v.id))],
	};
}

/** One-line summary for an export's warnings. */
export function describeLibraryFetch(lib: LibraryVariables): string[] {
	const out: string[] = [];
	if (lib.variables.length > 0) {
		// Name them once each; same-named collections from different libraries are counted.
		const counts = new Map<string, number>();
		for (const c of lib.collections) counts.set(c.name, (counts.get(c.name) ?? 0) + 1);
		const names = [...counts].map(([name, n]) => (n > 1 ? `"${name}" ×${n}` : `"${name}"`));
		out.push(
			`Included ${lib.variables.length} variable${lib.variables.length === 1 ? "" : "s"} from ${lib.collections.length} library collection${lib.collections.length === 1 ? "" : "s"} (${names.slice(0, 6).join(", ")}${names.length > 6 ? ", …" : ""}) so references to them resolve. They're marked as library tokens and are never created by figma_import_tokens.`,
		);
	}
	if (lib.missing.length > 0) {
		out.push(
			`${lib.missing.length} referenced librar${lib.missing.length === 1 ? "y variable" : "y variables"} couldn't be read (deleted, or in a library this file can't access); references to ${lib.missing.length === 1 ? "it" : "them"} stay unresolved.`,
		);
	}
	if (lib.truncated) out.push(`Stopped reading library variables at ${LIBRARY_VARIABLE_LIMIT}; some references may stay unresolved.`);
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
 * drop the library sets. Each library collection has its own modes, so a
 * theme's Light value resolves in the light library and Dark in the dark
 * one, exactly as Figma renders them. Returns how many values were written.
 */
export function inlineLibraryReferences(doc: TokenDocument): { doc: TokenDocument; inlined: number } {
	if (!doc.sets.some(isLibrarySet)) return { doc, inlined: 0 };
	const lookup = buildTokenLookup(doc);
	const index = new Map([...lookup].map(([k, e]) => [k, e.token]));
	const librarySetNames = new Set(doc.sets.filter(isLibrarySet).map((s) => s.name));
	const intoLibrary = (reference: string | undefined): boolean => {
		if (!reference) return false;
		const entry = lookup.get(reference.replace(/^\{|\}$/g, ""));
		return !!entry && librarySetNames.has(entry.setName);
	};
	let inlined = 0;
	const resolve = (value: TokenValue, mode: string): TokenValue | null => {
		const r = resolveAliasChain(value, mode, index);
		if (!r || r.literal === undefined) return null;
		inlined++;
		return { literal: r.literal, ...(r.rawColor ? { rawColor: r.rawColor } : {}) };
	};
	const sets = doc.sets.filter((s) => !isLibrarySet(s)).map((set) => ({
		...set,
		tokens: set.tokens.map((token) => {
			let changed = false;
			const values: Record<string, TokenValue> = {};
			for (const [mode, value] of Object.entries(token.values)) {
				let next = value;
				if (intoLibrary(value.reference)) {
					const r = resolve(value, mode);
					if (r) next = r;
				} else if (value.composed) {
					const c = value.composed;
					const color = "reference" in c.color && intoLibrary(c.color.reference) ? resolve({ reference: c.color.reference }, mode) : null;
					const opacity = "reference" in c.opacity && intoLibrary(c.opacity.reference) ? resolve({ reference: c.opacity.reference }, mode) : null;
					if (color || opacity) {
						next = {
							...value,
							composed: {
								...c,
								...(color ? { color: { literal: String(color.literal) } } : {}),
								...(opacity && typeof opacity.literal === "number" ? { opacity: { literal: opacity.literal } } : {}),
							},
						};
					}
				}
				if (next !== value) changed = true;
				values[mode] = next;
			}
			return changed ? { ...token, values } : token;
		}),
	}));
	return { doc: { ...doc, sets }, inlined };
}

/**
 * Import side of inlineLibraryReferences. A token file written without
 * library sets (CSS, SCSS, Tailwind, …) holds the referenced VALUE where
 * Figma holds an alias into a library. When the value equals what Figma's
 * alias resolves to, the file's token adopts Figma's reference, so
 * re-importing that file changes nothing instead of replacing a live library
 * alias with a hard-coded value. A different value is a real edit and stays.
 */
export function adoptLibraryAliases(codeDoc: TokenDocument, figmaDoc: TokenDocument): { doc: TokenDocument; adopted: number } {
	if (!figmaDoc.sets.some(isLibrarySet)) return { doc: codeDoc, adopted: 0 };
	const figmaLookup = buildTokenLookup(figmaDoc);
	const figmaIndex = new Map([...figmaLookup].map(([k, e]) => [k, e.token]));
	const librarySetNames = new Set(figmaDoc.sets.filter(isLibrarySet).map((s) => s.name));
	const intoLibrary = (reference: string | undefined): boolean => {
		if (!reference) return false;
		const entry = figmaLookup.get(reference.replace(/^\{|\}$/g, ""));
		return !!entry && librarySetNames.has(entry.setName);
	};
	const figmaByKey = new Map<string, TokenSet["tokens"][number]>();
	for (const set of figmaDoc.sets) {
		if (isLibrarySet(set)) continue;
		for (const t of set.tokens) figmaByKey.set(`${set.name}::${t.path.join(".")}`, t);
	}
	const same = (a: unknown, b: unknown) =>
		JSON.stringify(canonicalizeTokenValueForComparison({ literal: a })) ===
		JSON.stringify(canonicalizeTokenValueForComparison({ literal: b }));
	let adopted = 0;
	const sets = codeDoc.sets.map((set) => {
		if (isLibrarySet(set)) return set;
		return {
			...set,
			tokens: set.tokens.map((token) => {
				const figmaToken = figmaByKey.get(`${set.name}::${token.path.join(".")}`);
				if (!figmaToken) return token;
				let changed = false;
				const values: Record<string, TokenValue> = {};
				for (const [mode, value] of Object.entries(token.values)) {
					const figmaValue = figmaToken.values[mode];
					let next = value;
					if (value.literal !== undefined && !value.reference && figmaValue && intoLibrary(figmaValue.reference)) {
						const resolved = resolveAliasChain(figmaValue, mode, figmaIndex);
						if (resolved && resolved.literal !== undefined && same(value.literal, resolved.literal)) {
							next = { reference: figmaValue.reference };
							adopted++;
							changed = true;
						}
					}
					values[mode] = next;
				}
				return changed ? { ...token, values } : token;
			}),
		};
	});
	return { doc: { ...codeDoc, sets }, adopted };
}
