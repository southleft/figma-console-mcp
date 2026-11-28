/**
 * Content hashing for run plans and plan ids.
 *
 * `node:crypto` is fine to import statically: it isn't one of the built-ins the
 * module rules keep inside the port modules (fs, child_process, os), and the
 * Worker runtime provides `createHash` under `nodejs_compat`.
 */

import { createHash } from "node:crypto";

export function sha256Hex(text: string): string {
	return createHash("sha256").update(text, "utf8").digest("hex");
}

/**
 * JSON with object keys sorted at every level, so two semantically equal values
 * always hash the same regardless of insertion order. `undefined` members are
 * dropped (as JSON.stringify does) so optional fields don't perturb the hash.
 */
export function canonicalJson(value: unknown): string {
	return JSON.stringify(sortKeys(value));
}

function sortKeys(value: unknown): unknown {
	if (Array.isArray(value)) return value.map(sortKeys);
	if (value && typeof value === "object") {
		const out: Record<string, unknown> = {};
		for (const key of Object.keys(value as Record<string, unknown>).sort()) {
			const v = (value as Record<string, unknown>)[key];
			if (v !== undefined) out[key] = sortKeys(v);
		}
		return out;
	}
	return value;
}
