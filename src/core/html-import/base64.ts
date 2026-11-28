/**
 * Base64 helpers shared by Local (Node) and Cloud (Workers). Node's Buffer is much faster for the
 * multi-megabyte image and screenshot payloads CDP hands back; Workers have no Buffer, so the
 * fallback goes through atob/btoa in chunks (String.fromCharCode with one huge spread would blow
 * the argument-count limit).
 *
 * Worker-safe: Buffer is looked up at call time, never imported.
 */

interface BufferLike {
	from(
		data: Uint8Array | string,
		encoding?: string,
	): {
		toString(encoding: string): string;
		buffer: ArrayBufferLike;
		byteOffset: number;
		byteLength: number;
	};
}

function nodeBuffer(): BufferLike | null {
	const b = (globalThis as { Buffer?: BufferLike }).Buffer;
	return b && typeof b.from === "function" ? b : null;
}

const CHUNK = 0x8000;

export function bytesToBase64(bytes: Uint8Array): string {
	const B = nodeBuffer();
	if (B) return B.from(bytes).toString("base64");
	let binary = "";
	for (let i = 0; i < bytes.length; i += CHUNK) {
		binary += String.fromCharCode(...bytes.subarray(i, i + CHUNK));
	}
	return btoa(binary);
}

export function base64ToBytes(b64: string): Uint8Array {
	const B = nodeBuffer();
	if (B) {
		const buf = B.from(b64, "base64");
		return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
	}
	const binary = atob(b64.replace(/[^A-Za-z0-9+/=]/g, ""));
	const out = new Uint8Array(binary.length);
	for (let i = 0; i < binary.length; i++) out[i] = binary.charCodeAt(i);
	return out;
}

/** UTF-8 text → base64 (Fetch.fulfillRequest bodies are base64 of the raw bytes). */
export function utf8ToBase64(text: string): string {
	return bytesToBase64(new TextEncoder().encode(text));
}

/** Decoded size of a base64 string without decoding it (cap checks before allocating). */
export function base64DecodedLength(b64: string): number {
	const len = b64.length;
	if (len === 0) return 0;
	let padding = 0;
	if (b64.endsWith("==")) padding = 2;
	else if (b64.endsWith("=")) padding = 1;
	return Math.floor((len * 3) / 4) - padding;
}
