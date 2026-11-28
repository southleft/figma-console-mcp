/**
 * Diagram ids, source hashing, element keys and prototype-free records.
 *
 * Worker-safe: randomness comes only from `globalThis.crypto.getRandomValues`
 * and hashing is plain arithmetic over UTF-8 bytes (no `node:crypto`).
 */

const ID_ALPHABET = "abcdefghijklmnopqrstuvwxyz0123456789";
export const DIAGRAM_ID_RE = /^dgm_[a-z0-9]{10}$/;

/** `dgm_` plus 10 characters from [a-z0-9], unbiased. */
export function newDiagramId(): string {
	const cryptoObj = (globalThis as { crypto?: { getRandomValues<T extends ArrayBufferView>(a: T): T } }).crypto;
	if (!cryptoObj || typeof cryptoObj.getRandomValues !== "function") {
		throw new Error("crypto.getRandomValues is unavailable");
	}
	let out = "dgm_";
	const buf = new Uint8Array(32);
	while (out.length < 14) {
		cryptoObj.getRandomValues(buf);
		for (let i = 0; i < buf.length && out.length < 14; i++) {
			// 252 = 7 × 36: rejecting the top 4 byte values keeps every character equally likely.
			if (buf[i] < 252) out += ID_ALPHABET[buf[i] % 36];
		}
	}
	return out;
}

const encoder = new TextEncoder();

export function utf8Bytes(s: string): number {
	return encoder.encode(s).length;
}

/**
 * FNV-1a 64 over the UTF-8 bytes, as 16 hex characters. Computed with two
 * 32-bit halves so it stays exact without BigInt.
 */
export function sourceHash(text: string): string {
	const bytes = encoder.encode(text);
	// offset basis 0xcbf29ce484222325
	let hi = 0xcbf29ce4;
	let lo = 0x84222325;
	for (let i = 0; i < bytes.length; i++) {
		lo = (lo ^ bytes[i]) >>> 0;
		// × 0x100000001b3 = × (2^40 + 0x1b3)
		const loMul = lo * 0x1b3; // < 2^41, exact in a double
		const carry = Math.floor(loMul / 0x100000000);
		const newLo = loMul >>> 0;
		const newHi = (Math.imul(hi, 0x1b3) + carry + ((lo << 8) >>> 0)) >>> 0;
		hi = newHi;
		lo = newLo;
	}
	return hi.toString(16).padStart(8, "0") + lo.toString(16).padStart(8, "0");
}

/**
 * FNV-1a 32 over UTF-16 code units. The plugin-side `hash32` in the COMMON
 * snippet uses the same definition, so values computed here and in the plugin agree.
 */
export function hash32(s: string): string {
	let h = 0x811c9dc5;
	for (let i = 0; i < s.length; i++) {
		h ^= s.charCodeAt(i);
		h = Math.imul(h, 0x01000193) >>> 0;
	}
	return h.toString(16).padStart(8, "0");
}

// ---------------------------------------------------------------------------
// Element keys (dgmTag.k): root, n:<id>, e:<index>, g:<id>, x:<kind>:<n>
// ---------------------------------------------------------------------------

export const ROOT_KEY = "root";

export function nodeKey(id: string): string {
	return `n:${id}`;
}

export function edgeKey(index: number): string {
	return `e:${index}`;
}

export function groupKey(id: string): string {
	return `g:${id}`;
}

export function extraKey(kind: string, n: number | string): string {
	return `x:${kind}:${n}`;
}

export type ParsedKey =
	| { type: "root" }
	| { type: "node"; id: string }
	| { type: "edge"; index: number }
	| { type: "group"; id: string }
	| { type: "extra"; kind: string; n: string };

export function parseKey(key: string): ParsedKey | null {
	if (key === ROOT_KEY) return { type: "root" };
	const p = key.slice(0, 2);
	const rest = key.slice(2);
	if (p === "n:" && rest.length > 0) return { type: "node", id: rest };
	if (p === "g:" && rest.length > 0) return { type: "group", id: rest };
	if (p === "e:" && /^\d{1,9}$/.test(rest)) return { type: "edge", index: Number(rest) };
	if (p === "x:") {
		const colon = rest.indexOf(":");
		if (colon > 0 && colon < rest.length - 1) return { type: "extra", kind: rest.slice(0, colon), n: rest.slice(colon + 1) };
	}
	return null;
}

/**
 * An object with no prototype, for output maps keyed by source ids: a key of
 * `__proto__` becomes an own property and survives JSON.stringify.
 */
export function nullProtoRecord<T>(entries?: Iterable<readonly [string, T]>): Record<string, T> {
	const out = Object.create(null) as Record<string, T>;
	if (entries) {
		for (const [k, v] of entries) out[k] = v;
	}
	return out;
}
