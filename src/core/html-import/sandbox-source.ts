/**
 * What Figma's plugin sandbox refuses in a script's SOURCE TEXT, wherever it appears (inside a
 * string literal too), and the JSON rewrite that keeps page data from ever producing it.
 *
 * Found live (.notes/parity/live-results.md, SVG/assets testing 2026-11-28): a script whose text
 * contains `import` followed by `(` is rejected whole ("Syntax error: possible import expression
 * rejected around line N"), even inside a string; the restore-version title
 * "Before SVG import (Figma Console MCP)" blocked every assets update. That message is the
 * realms-shim source scanner's, which in the same pass also refuses `import` followed by `//` or
 * `/*`, `eval` followed by `(`, `//` or `/*`, and the HTML comment tokens `<!--` and `-->`. HTML
 * import embeds page text, layer names, SVG markup, URLs and the Figma file name in every script, so
 * all of these are neutralized, not just the one seen live.
 *
 * Worker-safe: no imports.
 */

/** Any source text matching this is refused by the sandbox (a superset: case-insensitive, no `\b`). */
export const SANDBOX_REJECTED_SOURCE =
	/<!--|-->|(?:import|eval)\s*(?:\(|\/[/*])/i;

/**
 * Rewrites a JSON text so its source contains nothing the sandbox refuses, without changing the
 * value it parses to. In JSON, `(`, `<`, `>` and `/` only ever appear inside strings, where a
 * `\uXXXX` escape decodes back to the same character:
 * - every `(` becomes `(` (closes `import(` / `eval(` in any spacing);
 * - the `<` of `<!--` and the `>` of `-->` become `<` / `>`;
 * - a `/` right after `import` or `eval` (and optional whitespace) becomes `/`.
 * Only `(` is escaped everywhere: it is the one a real page triggers often; the others are
 * targeted so SVG markup and base64 (full of `<`, `>` and `/`) don't grow.
 */
export function sandboxSafeJson(json: string): string {
	// Every rewrite below needs one of these characters (planning calls this once per character).
	if (!/[(<>/]/.test(json)) return json;
	return json
		.replace(/\(/g, "\\u0028")
		.replace(/<!--/g, "\\u003c!--")
		.replace(/-->/g, "--\\u003e")
		.replace(/(import|eval)(\s*)\//gi, "$1$2\\u002f");
}
