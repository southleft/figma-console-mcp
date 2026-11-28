/**
 * What `npm install figma-console-mcp` / `npx figma-console-mcp` installs must be
 * exactly what the npm entry point (src/local.ts) needs at runtime.
 *
 * Reported 2026-09-23 from a production dependency audit: figma-console-mcp →
 * @cloudflare/puppeteer → @puppeteer/browsers → extract-zip (high; symlink path
 * traversal, GHSA-7pqw-9j4j-h8q3 / GHSA-jmr9-qjv8-65gv, no fixed release). The
 * local server never loads Puppeteer — only the Cloudflare Worker (src/index.ts)
 * does — but it was a `dependency`, so every consumer installed it and every
 * consumer's audit flagged it, with no way for them to fix it.
 *
 * Both directions are guarded:
 *   - every package the local runtime graph imports is a declared `dependency`
 *     (moving something to devDependencies must never break `npx` users), and
 *   - Worker-only packages stay out of `dependencies`.
 */

import { readFileSync, existsSync, readdirSync } from "node:fs";
import { builtinModules } from "node:module";
import { dirname, resolve } from "node:path";

const root = resolve(__dirname, "..");
const pkg = JSON.parse(readFileSync(resolve(root, "package.json"), "utf8"));
const dependencies = new Set(Object.keys(pkg.dependencies ?? {}));

/** Loaded by a string name at runtime, which no import scan can see */
const LOADED_BY_NAME = new Set([
	"pino-pretty", // pino transport target in src/core/logger.ts (TTY mode)
]);

/** Used only by the Cloudflare Worker entry (src/index.ts), built from this repo */
const WORKER_ONLY = ["@cloudflare/puppeteer", "agents"];

/**
 * Runtime import specifiers in a source file (`import type` / `export type` are
 * erased at compile time and skipped).
 *
 * Static imports and re-exports start a line (Biome formats every module that
 * way), so text inside a string or a comment that only looks like one ("Template
 * files can only import 'figma' (import figma from 'figma')", a generated plugin
 * script's "…could not export ' + n.name + '…") isn't read as an import. Dynamic
 * import() and require() can sit mid-line, but not right after a quote, a dot or
 * a word character, and never in a comment line; a template interpolation such as
 * require('${name}') in an error message is never a specifier either.
 */
function runtimeSpecifiers(src: string): string[] {
	const STATIC = /^[ \t]*(?:import|export)\s+(type\s+)?(?:[^'";]*?\sfrom\s*)?['"]([^'"]+)['"]/gm;
	const DYNAMIC = /(?<![\w$.'"`])(?:import|require)\s*\(\s*['"]([^'"]+)['"]\s*\)/g;
	const code = src.replace(/^[ \t]*\/\/.*$/gm, "");
	const specs: string[] = [];
	for (const m of code.matchAll(STATIC)) if (!m[1]) specs.push(m[2]);
	for (const m of code.matchAll(DYNAMIC)) specs.push(m[1]);
	// A module specifier never contains whitespace or an interpolation.
	return specs.filter((spec) => !/\s|\$\{/.test(spec));
}

/** Bare package names imported at RUNTIME by the local entry's source graph */
function runtimeImportsOfLocalEntry(): Map<string, string> {
	const seen = new Set<string>();
	const bare = new Map<string, string>();

	const visit = (file: string) => {
		if (seen.has(file) || !existsSync(file)) return;
		seen.add(file);
		for (const spec of runtimeSpecifiers(readFileSync(file, "utf8"))) {
			if (spec.startsWith(".")) {
				const target = resolve(dirname(file), spec).replace(/\.js$/, ".ts");
				visit(target.endsWith(".ts") ? target : `${target}.ts`);
			} else if (!spec.startsWith("node:") && !builtinModules.includes(spec.split("/")[0])) {
				const name = spec.startsWith("@") ? spec.split("/").slice(0, 2).join("/") : spec.split("/")[0];
				if (!bare.has(name)) bare.set(name, file.replace(`${root}/`, ""));
			}
		}
	};
	visit(resolve(root, "src/local.ts"));
	return bare;
}

describe("published dependencies match the npm runtime", () => {
	const imports = runtimeImportsOfLocalEntry();

	it("walks a real graph (sanity check on the scanner itself)", () => {
		expect(imports.has("@modelcontextprotocol/server")).toBe(true);
		expect(imports.has("zod")).toBe(true);
		expect(imports.size).toBeGreaterThan(5);
	});

	it("every package the local server imports at runtime is a declared dependency", () => {
		const undeclared = [...imports].filter(([name]) => !dependencies.has(name)).map(([name, from]) => `${name} (imported by ${from})`);
		expect(undeclared).toEqual([]);
	});

	it("keeps Worker-only packages out of what npm users install", () => {
		for (const name of WORKER_ONLY) {
			expect({ name, inDependencies: dependencies.has(name) }).toEqual({ name, inDependencies: false });
			expect({ name, importedByLocal: imports.has(name) }).toEqual({ name, importedByLocal: false });
		}
	});

	it("declares no production dependency that the npm runtime never loads", () => {
		const unused = [...dependencies].filter((d) => !imports.has(d) && !LOADED_BY_NAME.has(d));
		// uuid predates this check and is unused everywhere — tracked separately
		expect(unused.filter((d) => d !== "uuid")).toEqual([]);
	});

	it("Code Connect adds no package: its modules load only zod, Node built-ins and each other", () => {
		// The CLI it runs is the repo's own @figma/code-connect, never a dependency of this package,
		// and the tests' TypeScript checks use the existing devDependency.
		const files = [
			...readdirSync(resolve(root, "src/core/codeconnect")).map((f) => `src/core/codeconnect/${f}`),
			"src/core/codeconnect-tools.ts",
			"src/core/codeconnect-cli-tools.ts",
		].filter((f) => f.endsWith(".ts"));
		expect(files.length).toBeGreaterThan(20);
		const packages = new Set<string>();
		for (const file of files) {
			for (const spec of runtimeSpecifiers(readFileSync(resolve(root, file), "utf8"))) {
				if (spec.startsWith(".") || spec.startsWith("node:") || builtinModules.includes(spec)) continue;
				packages.add(spec.startsWith("@") ? spec.split("/").slice(0, 2).join("/") : spec.split("/")[0]);
			}
		}
		expect([...packages].sort()).toEqual(["zod"]);
		expect(imports.has("typescript")).toBe(false);
		expect(dependencies.has("@figma/code-connect")).toBe(false);
	});

	it("reads only real imports, not import-shaped text in strings and comments", () => {
		const src = [
			'import { a } from "./a.js";',
			"import type { T } from \"pkg-types\";",
			"export { b } from './b.js';",
			"import {",
			"\tc,",
			'} from "multi-line";',
			'const fs = await import(/* x */ "node:fs");',
			'const m = await import("dyn");',
			"const r = require('req');",
			"// const figma = require('figma')",
			"const msg = \"Template files can only import 'figma' (import figma from 'figma').\";",
			"const e = `found require('${name}')`;",
			"const q = \"require('x')\";",
			"const s = \"could not export ' + n.name + '\";",
		].join("\n");
		expect(runtimeSpecifiers(src).sort()).toEqual(["./a.js", "./b.js", "dyn", "multi-line", "req"]);
	});

	it("does not publish the Worker build, whose imports are dev-only", () => {
		expect(pkg.files).toContain("!dist/cloudflare");
	});
});
