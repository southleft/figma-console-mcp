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
import { buildTokenLookup, slugifySetName } from "./alias-resolver.js";
import { isComposedColor, isVariableAlias } from "./composed-value.js";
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
	if (isVariableAlias(value)) return typeof value.id === "string" ? [value.id] : [];
	if (isComposedColor(value)) return [...aliasTargets(value.color), ...aliasTargets(value.opacity)];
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
	// Each level of the walk is read in parallel; levels follow alias chains.
	return `
let level = ${JSON.stringify(ids)};
const seen = new Set(level);
const variables = [];
const missing = [];
const collectionIds = new Set();
let truncated = false;
const targetsOf = (val) => {
	if (val && val.type === 'VARIABLE_ALIAS') return [val.id];
	if (val && typeof val === 'object' && 'color' in val && 'opacity' in val && !('r' in val)) return [val.color, val.opacity].filter((p) => p && p.type === 'VARIABLE_ALIAS').map((p) => p.id);
	return [];
};
while (level.length) {
	if (variables.length + level.length > ${limit}) { level = level.slice(0, Math.max(0, ${limit} - variables.length)); truncated = true; }
	const found = await Promise.all(level.map((id) => figma.variables.getVariableByIdAsync(id).catch(() => null)));
	const next = [];
	found.forEach((v, i) => {
		if (!v) { missing.push(level[i]); return; }
		const valuesByMode = {};
		for (const [modeId, val] of Object.entries(v.valuesByMode)) {
			valuesByMode[modeId] = val;
			for (const t of targetsOf(val)) if (!seen.has(t)) { seen.add(t); next.push(t); }
		}
		collectionIds.add(v.variableCollectionId);
		variables.push({ id: v.id, name: v.name, key: v.key, resolvedType: v.resolvedType, variableCollectionId: v.variableCollectionId, description: v.description || '', scopes: v.scopes, valuesByMode, remote: true });
	});
	if (truncated) break;
	level = next;
}
const collections = (await Promise.all([...collectionIds].map((cid) => figma.variables.getVariableCollectionByIdAsync(cid).catch(() => null)))).filter(Boolean).map((c) => ({ id: c.id, name: c.name, key: c.key, modes: c.modes, variableIds: variables.filter((v) => v.variableCollectionId === c.id).map((v) => v.id), library: { collectionKey: c.key } }));
// A variable whose collection couldn't be read can't be placed in a set:
// report it missing (references stay opaque) rather than half-include it.
const readCollections = new Set(collections.map((c) => c.id));
const placed = variables.filter((v) => readCollections.has(v.variableCollectionId));
for (const v of variables) if (!readCollections.has(v.variableCollectionId)) missing.push(v.id);
return { variables: placed, collections, missing, truncated };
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
 * another library's (two libraries can both have "palette/light") — gets
 * a short tag from its key: "palette/light (a1b2c3)". Same input, same
 * names, so export and import agree.
 */
export function withLibraryVariables<P extends { collections: any[]; variables: any[] }>(payload: P, lib: LibraryVariables): P {
	const localCollections = new Set(payload.collections.map((c) => c.id));
	const localVariables = new Set(payload.variables.map((v) => v.id));
	const added = lib.collections
		.filter((c) => !localCollections.has(c.id))
		.sort((a, b) => String(a.key ?? a.id).localeCompare(String(b.key ?? b.id)));
	// Sets are keyed by their slug ("Primitives" and "primitives" are the same
	// key), so collisions are judged on slugs.
	const slug = (name: string) => slugifySetName(name);
	const nameCount = new Map<string, number>();
	for (const c of [...payload.collections, ...added]) nameCount.set(slug(c.name), (nameCount.get(slug(c.name)) ?? 0) + 1);
	const taken = new Set(payload.collections.map((c) => slug(c.name)));
	const renamed = added.map((c) => {
		if ((nameCount.get(slug(c.name)) ?? 0) < 2 && !taken.has(slug(c.name))) return c;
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
export function inlineLibraryReferences(doc: TokenDocument): { doc: TokenDocument; inlined: number; unresolved: number } {
	if (!doc.sets.some(isLibrarySet)) return { doc, inlined: 0, unresolved: 0 };
	const lib = libraryContext(doc);
	let inlined = 0;
	let unresolved = 0;
	// The value a reference into a library resolves to, or the opaque library
	// sentinel (formatters skip it with a comment, as before) when it can't.
	const replace = (reference: string, mode: string): TokenValue => {
		const r = lib.resolve(reference, mode);
		if (r) {
			inlined++;
			return { literal: r.literal, ...(r.rawColor ? { rawColor: r.rawColor } : {}) };
		}
		unresolved++;
		return { reference: lib.sentinel(reference) };
	};
	const sets = doc.sets.filter((s) => !isLibrarySet(s)).map((set) => ({
		...set,
		tokens: set.tokens.map((token) => {
			let changed = false;
			const values: Record<string, TokenValue> = {};
			for (const [mode, value] of Object.entries(token.values)) {
				let next = value;
				if (value.reference && lib.isLibraryRef(value.reference)) {
					next = replace(value.reference, mode);
				} else if (value.composed) {
					const c = value.composed;
					const colorRef = "reference" in c.color && lib.isLibraryRef(c.color.reference) ? c.color.reference : null;
					const opacityRef = "reference" in c.opacity && lib.isLibraryRef(c.opacity.reference) ? c.opacity.reference : null;
					if (colorRef || opacityRef) {
						const color = colorRef ? replace(colorRef, mode) : null;
						const opacity = opacityRef ? replace(opacityRef, mode) : null;
						next = {
							...value,
							composed: {
								...c,
								...(color ? { color: color.literal !== undefined ? { literal: String(color.literal) } : { reference: color.reference! } } : {}),
								...(opacity ? { opacity: typeof opacity.literal === "number" ? { literal: opacity.literal } : { reference: opacity.reference ?? lib.sentinel(opacityRef!) } } : {}),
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
	return { doc: { ...doc, sets }, inlined, unresolved };
}

/**
 * Lookups over a document's library sets: whether a reference lands in one,
 * what it resolves to, and its opaque `{__library:<variableId>}` form.
 *
 * Resolution follows the chain and picks, in each collection, the mode of
 * the same name or else the collection's default (first) mode — what Figma
 * uses when nothing sets a mode for that collection. A library has its own
 * modes ("default"), so a theme's "Dark" reads the library's default.
 */
function libraryContext(doc: TokenDocument) {
	const lookup = buildTokenLookup(doc);
	const librarySetNames = new Set(doc.sets.filter(isLibrarySet).map((s) => s.name));
	const setModes = new Map(doc.sets.map((s) => [s.name, s.modes]));
	const entry = (reference: string) => lookup.get(reference.replace(/^\{|\}$/g, ""));
	const isLibraryRef = (reference: string | undefined): reference is string => {
		if (!reference) return false;
		const e = entry(reference);
		return !!e && librarySetNames.has(e.setName);
	};
	const resolve = (reference: string, mode: string): TokenValue | null => {
		let ref = reference;
		const seen = new Set<string>();
		for (let hop = 0; hop < 64; hop++) {
			const key = ref.replace(/^\{|\}$/g, "");
			if (seen.has(key)) return null;
			seen.add(key);
			const e = lookup.get(key);
			if (!e) return null;
			const modes = setModes.get(e.setName) ?? [];
			const v = e.token.values[mode] ?? (modes[0] !== undefined ? e.token.values[modes[0]] : undefined) ?? Object.values(e.token.values)[0];
			if (!v) return null;
			if (v.reference) {
				ref = v.reference;
				continue;
			}
			return v.literal === undefined ? null : v;
		}
		return null;
	};
	const sentinel = (reference: string): string => {
		const id = entry(reference)?.token.extensions?.["figma-console-mcp"]?.variableId;
		return typeof id === "string" ? `{__library:${id}}` : "{unknown}";
	};
	return { isLibraryRef, resolve, sentinel };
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
	const canon = (reference: string): string => (lib.isLibraryRef(reference) ? lib.sentinel(reference) : reference);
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
								let next = value;
								if (value.reference && lib.isLibraryRef(value.reference)) {
									next = { ...value, reference: canon(value.reference) };
								} else if (value.composed) {
									const c = value.composed;
									const color = "reference" in c.color && lib.isLibraryRef(c.color.reference) ? { reference: canon(c.color.reference) } : c.color;
									const opacity = "reference" in c.opacity && lib.isLibraryRef(c.opacity.reference) ? { reference: canon(c.opacity.reference) } : c.opacity;
									if (color !== c.color || opacity !== c.opacity) next = { ...value, composed: { ...c, color, opacity } };
								}
								if (next !== value) changed = true;
								values[mode] = next;
							}
							return changed ? { ...token, values } : token;
						}),
					},
		),
	};
}

/**
 * Import side of inlineLibraryReferences, for VALUE-ONLY token files (CSS,
 * SCSS, Tailwind, plain JSON — formats that write a library value where
 * Figma holds an alias into the library). When the value equals what
 * Figma's alias resolves to, the file's token adopts Figma's reference, so
 * re-importing the file changes nothing instead of replacing a live library
 * alias with a hard-coded value. A different value is a real edit and stays.
 * Not for DTCG: there a hard-coded value where an alias was is deliberate.
 *
 * When the library couldn't be read (Figma's side holds the opaque
 * `{__library:…}` form), the value can't be checked; with `keepUnverifiable`
 * Figma's alias is kept rather than overwritten.
 */
export function adoptLibraryAliases(
	codeDoc: TokenDocument,
	figmaDoc: TokenDocument,
	opts: { keepUnverifiable?: boolean; onlySets?: Set<string> } = {},
): { doc: TokenDocument; adopted: number; unverified: number } {
	const lib = libraryContext(figmaDoc);
	// Adopted values take the canonical {__library:<id>} form, which is how
	// import compares references (canonicalizeLibraryReferences): the file
	// has no library sets to canonicalize them later.
	const canonicalFigma = canonicalizeLibraryReferences(figmaDoc);
	const figmaByKey = new Map<string, { raw: TokenSet["tokens"][number]; canon: TokenSet["tokens"][number] }>();
	const canonSets = new Map(canonicalFigma.sets.map((s) => [s.name, s]));
	for (const set of figmaDoc.sets) {
		if (isLibrarySet(set)) continue;
		const canonSet = canonSets.get(set.name)!;
		set.tokens.forEach((t, i) => figmaByKey.set(`${set.name}::${t.path.join(".")}`, { raw: t, canon: canonSet.tokens[i] }));
	}
	const same = (a: unknown, b: unknown) =>
		JSON.stringify(canonicalizeTokenValueForComparison({ literal: a })) ===
		JSON.stringify(canonicalizeTokenValueForComparison({ literal: b }));
	const opaque = (reference: string | undefined) => !!reference && /^\{?__library:/.test(reference);
	const composedIntoLibrary = (v: TokenValue | undefined) =>
		!!v?.composed &&
		(("reference" in v.composed.color && lib.isLibraryRef(v.composed.color.reference)) ||
			("reference" in v.composed.opacity && lib.isLibraryRef(v.composed.opacity.reference)));
	let adopted = 0;
	let unverified = 0;
	const sets = codeDoc.sets.map((set) => {
		if (isLibrarySet(set) || (opts.onlySets && !opts.onlySets.has(set.name))) return set;
		return {
			...set,
			tokens: set.tokens.map((token) => {
				const figmaToken = figmaByKey.get(`${set.name}::${token.path.join(".")}`);
				if (!figmaToken) return token;
				let changed = false;
				const values: Record<string, TokenValue> = {};
				for (const [mode, value] of Object.entries(token.values)) {
					const figmaValue = figmaToken.raw.values[mode];
					const canonValue = figmaToken.canon.values[mode];
					let next = value;
					if (value.literal !== undefined && !value.reference && !value.composed && figmaValue) {
						if (figmaValue.reference && lib.isLibraryRef(figmaValue.reference)) {
							const resolved = lib.resolve(figmaValue.reference, mode);
							if (resolved && same(value.literal, resolved.literal)) {
								next = { reference: canonValue.reference };
								adopted++;
							}
						} else if (composedIntoLibrary(figmaValue)) {
							// A library color at an opacity: the file holds what it renders as.
							if (figmaValue.literal !== undefined && same(value.literal, figmaValue.literal)) {
								next = canonValue;
								adopted++;
							}
						} else if (opts.keepUnverifiable && opaque(figmaValue.reference)) {
							next = { reference: figmaValue.reference };
							unverified++;
						}
					}
					if (next !== value) changed = true;
					values[mode] = next;
				}
				return changed ? { ...token, values } : token;
			}),
		};
	});
	return { doc: { ...codeDoc, sets }, adopted, unverified };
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
export function documentForFormat(doc: TokenDocument, format: string, opts: { splitByMode?: boolean } = {}): TokenDocument {
	if (format === "dtcg") return opts.splitByMode ? withoutLibrarySets(canonicalizeLibraryReferences(doc)) : doc;
	return inlineLibraryReferences(doc).doc;
}

/**
 * Read the library variables a payload's aliases point into and add them.
 * Shared by export, import and the Token Browser. Never throws: a failed
 * read leaves the payload as it was and says so in `warnings`.
 */
export async function resolveLibraryAliases<P extends { collections: any[]; variables: any[] }>(
	payload: P,
	read: (ids: string[]) => Promise<LibraryVariables>,
	opts: { collectionIds?: string[] } = {},
): Promise<{ payload: P; warnings: string[]; failed: boolean }> {
	const ids = unknownAliasIds(payload, opts.collectionIds);
	if (ids.length === 0) return { payload, warnings: [], failed: false };
	try {
		const lib = await read(ids);
		return { payload: withLibraryVariables(payload, lib), warnings: describeLibraryFetch(lib), failed: false };
	} catch (err) {
		return {
			payload,
			warnings: [
				`${ids.length} reference${ids.length === 1 ? "" : "s"} to variables in other libraries stayed unresolved: reading them failed (${err instanceof Error ? err.message : String(err)}).`,
			],
			failed: true,
		};
	}
}
