/**
 * Remote component → library location (spec §4.9).
 *
 * An instance of a library component points at a local copy of the main
 * component; its node id means nothing in the library file. A `// url=` must
 * point at the library's own node, so remote mains are resolved by key:
 * through a connected library file (KEY_LOOKUP_SCRIPT) or REST
 * (/v1/components/:key, /v1/component_sets/:key). Results are cached by key.
 */

import type { CcFigmaApi, ConnectedFile } from "./figma-context.js";
import { normalizeNodeId } from "./figma-url.js";
import { LIMITS } from "./limits.js";

export interface MainRef {
	key: string;
	id: string;
	remote: boolean;
	name?: string;
	set?: { id: string; key?: string } | null;
	/** A remote main without a parent: it may be a variant whose set wasn't loaded. */
	maybeVariant?: boolean;
}

export interface LibraryLocation {
	fileKey: string;
	nodeId: string;
	by: "same-file" | "connected-library" | "rest";
}

export type LibraryResolution = LibraryLocation | { unresolved: string };

export interface ResolveLibraryContext {
	activeFileKey: string | null;
	connectedFiles?: ConnectedFile[];
	/** File keys the repo's Code Connect docs point at: likely libraries. */
	docFileKeys?: Iterable<string>;
	api?: CcFigmaApi | null;
	signal?: AbortSignal;
	/** KEY_LOOKUP_SCRIPT in a connected file; injected to keep this module free of bridge code. */
	keyLookup?: (
		fileKey: string,
		keys: string[],
	) => Promise<Map<string, { nodeId: string; setNodeId?: string }>>;
}

interface CacheEntry {
	loc: LibraryLocation;
	at: number;
}

// Insertion-ordered Map as an LRU: re-set on hit, evict the oldest past the cap.
const cache = new Map<string, CacheEntry>();

function cacheGet(key: string): LibraryLocation | undefined {
	const hit = cache.get(key);
	if (!hit) return undefined;
	if (Date.now() - hit.at > LIMITS.keyCacheTtlMs) {
		cache.delete(key);
		return undefined;
	}
	cache.delete(key);
	cache.set(key, hit);
	return hit.loc;
}

function cacheSet(key: string, loc: LibraryLocation): void {
	cache.delete(key);
	cache.set(key, { loc, at: Date.now() });
	while (cache.size > LIMITS.keyCacheEntries) {
		const oldest = cache.keys().next().value;
		if (oldest === undefined) break;
		cache.delete(oldest);
	}
}

export function clearLibraryCacheForTesting(): void {
	cache.clear();
}

function unresolvedText(main: MainRef): string {
	// Both modes: Local reads REST with FIGMA_ACCESS_TOKEN, Cloud with the OAuth sign-in.
	return `Library component '${(main.name ?? main.key).slice(0, 120)}' can't be matched: its library file isn't open in Figma with the Desktop Bridge, and looking it up over REST (library_assets:read) wasn't possible.`;
}

function obj(v: unknown): Record<string, unknown> | undefined {
	return v && typeof v === "object" && !Array.isArray(v)
		? (v as Record<string, unknown>)
		: undefined;
}

/** Meta from /v1/components/:key or /v1/component_sets/:key → location. */
function locationFromMeta(meta: unknown): LibraryLocation | null {
	const m = obj(obj(meta)?.meta) ?? obj(meta);
	if (!m) return null;
	const fileKey = typeof m.file_key === "string" ? m.file_key : null;
	const setNode = obj(obj(m.containing_frame)?.containingComponentSet)?.nodeId;
	const raw = typeof setNode === "string" ? setNode : m.node_id;
	const nodeId = typeof raw === "string" ? normalizeNodeId(raw) : null;
	if (!fileKey || !/^[A-Za-z0-9]{1,128}$/.test(fileKey) || !nodeId) return null;
	return { fileKey, nodeId, by: "rest" };
}

async function mapLimit<T, R>(
	items: T[],
	limit: number,
	fn: (item: T) => Promise<R>,
	signal?: AbortSignal,
): Promise<R[]> {
	const out = new Array<R>(items.length);
	let next = 0;
	const worker = async () => {
		while (next < items.length) {
			if (signal?.aborted) return;
			const i = next++;
			out[i] = await fn(items[i]);
		}
	};
	await Promise.all(
		Array.from({ length: Math.min(limit, items.length) }, worker),
	);
	return out;
}

/**
 * Resolve many mains at once: cache, then one KEY_LOOKUP per connected library
 * file, then REST with concurrency 5. Keyed by component key.
 */
export async function resolveLibraryLocations(
	mains: MainRef[],
	ctx: ResolveLibraryContext,
): Promise<Map<string, LibraryResolution>> {
	const out = new Map<string, LibraryResolution>();
	const todo: MainRef[] = [];
	for (const m of mains) {
		if (out.has(m.key)) continue;
		if (!m.remote && !m.maybeVariant) {
			out.set(
				m.key,
				ctx.activeFileKey
					? {
							fileKey: ctx.activeFileKey,
							nodeId: m.set?.id ?? m.id,
							by: "same-file",
						}
					: { unresolved: "The active file's key isn't available." },
			);
			continue;
		}
		const hit = m.key ? cacheGet(m.key) : undefined;
		if (hit) {
			out.set(m.key, hit);
			continue;
		}
		todo.push(m);
	}
	if (todo.length === 0) return out;

	// Connected library files the docs point at (Local Mode).
	if (ctx.keyLookup && ctx.connectedFiles?.length) {
		const docKeys = new Set(ctx.docFileKeys ?? []);
		const candidates = ctx.connectedFiles
			.map((f) => f.fileKey)
			.filter(
				(k): k is string =>
					!!k && k !== ctx.activeFileKey && (docKeys.size === 0 || docKeys.has(k)),
			);
		for (const fileKey of candidates) {
			if (ctx.signal?.aborted) break;
			const pending = todo.filter((m) => !out.has(m.key) && m.key);
			if (pending.length === 0) break;
			const keys = [
				...new Set(
					pending.flatMap((m) => (m.set?.key ? [m.key, m.set.key] : [m.key])),
				),
			];
			let found: Map<string, { nodeId: string; setNodeId?: string }>;
			try {
				found = await ctx.keyLookup(fileKey, keys);
			} catch {
				continue;
			}
			for (const m of pending) {
				const hit =
					(m.set?.key ? found.get(m.set.key) : undefined) ?? found.get(m.key);
				if (!hit) continue;
				const loc: LibraryLocation = {
					fileKey,
					nodeId: hit.setNodeId ?? hit.nodeId,
					by: "connected-library",
				};
				cacheSet(m.key, loc);
				out.set(m.key, loc);
			}
		}
	}

	const remaining = todo.filter((m) => !out.has(m.key));
	if (remaining.length && ctx.api) {
		const api = ctx.api;
		const results = await mapLimit(
			remaining,
			5,
			async (m): Promise<LibraryResolution> => {
				try {
					if (m.set?.key) {
						const loc = locationFromMeta(await api.getComponentSetByKey(m.set.key));
						if (loc) return loc;
					}
					if (m.key) {
						const loc = locationFromMeta(await api.getComponentByKey(m.key));
						if (loc) return loc;
					}
					return {
						unresolved: `Library component '${(m.name ?? m.key).slice(0, 120)}' isn't published to a team library, so its library file can't be looked up.`,
					};
				} catch (e) {
					const status = (e as { status?: unknown })?.status;
					const msg = e instanceof Error ? e.message : String(e);
					if (status === 403 || /\(403\)/.test(msg))
						return {
							unresolved: `Looking up library component '${(m.name ?? m.key).slice(0, 120)}' was refused (403); the token needs library_assets:read.`,
						};
					if (status === 404 || /\(404\)/.test(msg))
						return {
							unresolved: `Library component '${(m.name ?? m.key).slice(0, 120)}' isn't published to a team library, so its library file can't be looked up.`,
						};
					return { unresolved: unresolvedText(m) };
				}
			},
			ctx.signal,
		);
		remaining.forEach((m, i) => {
			const r = results[i];
			if (!r) return;
			if (!("unresolved" in r)) cacheSet(m.key, r);
			out.set(m.key, r);
		});
	}
	for (const m of todo)
		if (!out.has(m.key)) out.set(m.key, { unresolved: unresolvedText(m) });
	return out;
}

export async function resolveLibraryLocation(
	main: MainRef,
	ctx: ResolveLibraryContext,
): Promise<LibraryResolution> {
	const r = await resolveLibraryLocations([main], ctx);
	return r.get(main.key) ?? { unresolved: unresolvedText(main) };
}
