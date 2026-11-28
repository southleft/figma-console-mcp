/**
 * Parsed-doc cache for the Code Connect index (spec §4.7 "Cache").
 *
 * The repo walk always runs (it's the cheap part and is what finds new files);
 * this caches only the expensive per-file parse, keyed by path + mtime + size +
 * the config fingerprint that shaped the docs. LRU of LIMITS.docCacheFiles
 * entries and LIMITS.docCacheBytes of held text across at most
 * LIMITS.docCacheRoots roots: parsed docs keep their template source, so an
 * entry count alone wouldn't bound memory.
 *
 * Kept apart from scan.ts so paths.ts can invalidate after a write without an
 * import cycle.
 */

import { LIMITS } from "./limits.js";

interface Entry<T> {
	value: T;
	/** Approximate bytes the value holds (its template text). */
	weight: number;
}

// Map preserves insertion order; re-inserting on access makes the first key the
// least recently used, for both roots and per-root entries.
const roots = new Map<string, Map<string, Entry<unknown>>>();
let total = 0;
let totalBytes = 0;

function weightOf(m: Map<string, Entry<unknown>>): number {
	let w = 0;
	for (const e of m.values()) w += e.weight;
	return w;
}

function touchRoot(root: string): Map<string, Entry<unknown>> {
	let m = roots.get(root);
	if (m) {
		roots.delete(root);
		roots.set(root, m);
		return m;
	}
	m = new Map();
	roots.set(root, m);
	while (roots.size > LIMITS.docCacheRoots) {
		const oldest = roots.keys().next().value as string;
		const om = roots.get(oldest);
		total -= om?.size ?? 0;
		totalBytes -= om ? weightOf(om) : 0;
		roots.delete(oldest);
	}
	return m;
}

export function cacheGet<T>(root: string, key: string): T | undefined {
	const m = roots.get(root);
	const e = m?.get(key);
	if (!m || !e) return undefined;
	m.delete(key);
	m.set(key, e);
	touchRoot(root);
	return e.value as T;
}

export function cacheSet<T>(root: string, key: string, value: T, weight = 0): void {
	// One entry heavier than the whole budget is never kept.
	if (weight > LIMITS.docCacheBytes) return;
	const m = touchRoot(root);
	const prev = m.get(key);
	if (prev) {
		m.delete(key);
		total--;
		totalBytes -= prev.weight;
	}
	m.set(key, { value, weight });
	total++;
	totalBytes += weight;
	while (total > LIMITS.docCacheFiles || totalBytes > LIMITS.docCacheBytes) {
		// Evict from the least recently used root first.
		const [oldestRoot, entries] = roots.entries().next().value as [
			string,
			Map<string, Entry<unknown>>,
		];
		const oldestKey = entries.keys().next().value;
		if (oldestKey === undefined) {
			roots.delete(oldestRoot);
			continue;
		}
		totalBytes -= entries.get(oldestKey)?.weight ?? 0;
		entries.delete(oldestKey);
		total--;
		if (entries.size === 0 && oldestRoot !== root) roots.delete(oldestRoot);
	}
}

/** Drop every cached parse under `root` (called after any write inside it). */
export function invalidateIndex(root: string): void {
	const m = roots.get(root);
	if (!m) return;
	total -= m.size;
	totalBytes -= weightOf(m);
	roots.delete(root);
}

/** Test hook: inspect cache occupancy. */
export function getIndexCacheStats(): { roots: string[]; entries: number; bytes: number } {
	return { roots: [...roots.keys()], entries: total, bytes: totalBytes };
}

/** Test hook: start from an empty cache. */
export function clearIndexCacheForTesting(): void {
	roots.clear();
	total = 0;
	totalBytes = 0;
}
