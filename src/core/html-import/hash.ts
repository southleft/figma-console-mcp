/**
 * SHA-256 for image dedupe (spec §6.5 step 4). Web Crypto is present in Node 20+ and in Workers, so
 * one implementation serves both bundles; nothing here imports node:crypto.
 */

export async function sha256Hex(bytes: Uint8Array): Promise<string> {
	const subtle = globalThis.crypto?.subtle;
	if (!subtle) throw new Error("Web Crypto (crypto.subtle) isn't available.");
	// A copy guarantees an ArrayBuffer-backed view (subtle.digest rejects SharedArrayBuffer views).
	const view = new Uint8Array(bytes.byteLength);
	view.set(bytes);
	const digest = new Uint8Array(await subtle.digest("SHA-256", view));
	let out = "";
	for (const b of digest) out += b.toString(16).padStart(2, "0");
	return out;
}

/** 12 random hex chars: the per-call import id the plugin tags top-level nodes with (§11.2). */
export function randomImportId(): string {
	const bytes = new Uint8Array(6);
	globalThis.crypto.getRandomValues(bytes);
	let out = "";
	for (const b of bytes) out += b.toString(16).padStart(2, "0");
	return out;
}
