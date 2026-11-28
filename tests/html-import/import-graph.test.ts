/**
 * Bundle boundaries for HTML import (html.md §3.1): the Worker bundles html-import-tools.ts and
 * everything under src/core/html-import/ except local/, so none of it may import Node built-ins,
 * `ws`, puppeteer or local/ at runtime. And src/local.ts must never reach src/cloud-html-capture.ts.
 */
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import * as path from "node:path";

const ROOT = path.resolve(__dirname, "../..");
const SRC = path.join(ROOT, "src");
const HTML_IMPORT = path.join(SRC, "core", "html-import");
const LOCAL_DIR = path.join(HTML_IMPORT, "local") + path.sep;

const FORBIDDEN_IN_WORKER_GRAPH = [
	/^(node:)?child_process$/,
	/^(node:)?fs(\/promises)?$/,
	/^(node:)?os$/,
	/^(node:)?path$/,
	/^ws$/,
	/^@cloudflare\/puppeteer$/,
];

/** Runtime import specifiers (type-only imports and exports are skipped). */
function runtimeSpecifiers(file: string): string[] {
	const text = readFileSync(file, "utf8")
		.replace(/\/\*[\s\S]*?\*\//g, "")
		.replace(/^\s*\/\/.*$/gm, "");
	const out: string[] = [];
	const statement = /(?:^|\n)\s*(import|export)\s+(type\s+)?([^;]*?)\s+from\s+["']([^"']+)["']/g;
	for (const m of text.matchAll(statement)) {
		if (m[2]) continue;
		// `import { type A, type B } from` is type-only too.
		const clause = m[3] ?? "";
		const braces = /^\{([^}]*)\}$/.exec(clause.trim());
		if (braces && (braces[1] ?? "").split(",").every((part) => part.trim() === "" || part.trim().startsWith("type "))) continue;
		out.push(m[4] as string);
	}
	for (const m of text.matchAll(/(?:^|\n)\s*import\s+["']([^"']+)["']/g)) out.push(m[1] as string);
	for (const m of text.matchAll(/\b(?:import|require)\(\s*["']([^"']+)["']\s*\)/g)) out.push(m[1] as string);
	return out;
}

function resolveRelative(from: string, spec: string): string | null {
	const base = path.resolve(path.dirname(from), spec);
	const candidates = [base.replace(/\.js$/, ".ts"), `${base}.ts`, path.join(base, "index.ts"), base];
	for (const c of candidates) if (existsSync(c) && statSync(c).isFile()) return c;
	return null;
}

function walk(entries: string[]): { files: Set<string>; bare: Map<string, string[]> } {
	const files = new Set<string>();
	const bare = new Map<string, string[]>();
	const queue = [...entries];
	while (queue.length) {
		const file = queue.pop() as string;
		if (files.has(file)) continue;
		files.add(file);
		for (const spec of runtimeSpecifiers(file)) {
			if (spec.startsWith(".")) {
				const resolved = resolveRelative(file, spec);
				if (resolved && resolved.endsWith(".ts")) queue.push(resolved);
			} else {
				const list = bare.get(spec) ?? [];
				list.push(path.relative(ROOT, file));
				bare.set(spec, list);
			}
		}
	}
	return { files, bare };
}

function tsFilesUnder(dir: string): string[] {
	const out: string[] = [];
	for (const name of readdirSync(dir)) {
		const full = path.join(dir, name);
		if (statSync(full).isDirectory()) out.push(...tsFilesUnder(full));
		else if (name.endsWith(".ts")) out.push(full);
	}
	return out;
}

describe("HTML import bundle boundaries", () => {
	it("the scanner sees runtime imports and skips type-only ones", () => {
		const specs = runtimeSpecifiers(path.join(HTML_IMPORT, "local", "chrome-process.ts"));
		expect(specs).toContain("node:child_process");
		expect(specs).toContain("../cdp/cdp-connection.js");
		expect(specs).not.toContain("node:stream");
		expect(runtimeSpecifiers(path.join(HTML_IMPORT, "types.ts"))).toEqual([]);
	});

	it("Worker-bundled modules never import Node built-ins, ws, puppeteer or local/", () => {
		const entries = tsFilesUnder(HTML_IMPORT).filter((f) => !f.startsWith(LOCAL_DIR));
		const tools = path.join(SRC, "core", "html-import-tools.ts");
		if (existsSync(tools)) entries.push(tools);
		expect(entries.length).toBeGreaterThan(5);
		const { files, bare } = walk(entries);
		const reachedLocal = [...files].filter((f) => f.startsWith(LOCAL_DIR)).map((f) => path.relative(ROOT, f));
		expect(reachedLocal).toEqual([]);
		const offending = [...bare.entries()]
			.filter(([spec]) => FORBIDDEN_IN_WORKER_GRAPH.some((re) => re.test(spec)))
			.map(([spec, from]) => `${spec} ← ${from.join(", ")}`);
		expect(offending).toEqual([]);
	});

	it("src/cloud-html-capture.ts is Worker-safe: puppeteer only there, no Node built-ins, ws or local/", () => {
		const cloud = path.join(SRC, "cloud-html-capture.ts");
		expect(existsSync(cloud)).toBe(true);
		const { files, bare } = walk([cloud]);
		expect([...files].filter((f) => f.startsWith(LOCAL_DIR))).toEqual([]);
		const offending = [...bare.entries()]
			.filter(([spec]) => FORBIDDEN_IN_WORKER_GRAPH.some((re) => re.test(spec)))
			.filter(([spec, from]) => !(spec === "@cloudflare/puppeteer" && from.every((f) => f === path.join("src", "cloud-html-capture.ts"))))
			.map(([spec, from]) => `${spec} ← ${from.join(", ")}`);
		expect(offending).toEqual([]);
		expect(bare.get("@cloudflare/puppeteer")).toEqual([path.join("src", "cloud-html-capture.ts")]);
		// Nothing under html-import (bundled into both entry points) reaches the Cloud module.
		const entries = tsFilesUnder(HTML_IMPORT).filter((f) => !f.startsWith(LOCAL_DIR));
		expect([...walk(entries).files]).not.toContain(cloud);
	});

	it("src/local.ts never reaches src/cloud-html-capture.ts", () => {
		const { files } = walk([path.join(SRC, "local.ts")]);
		expect(files.size).toBeGreaterThan(10);
		expect([...files].map((f) => path.relative(ROOT, f))).not.toContain(path.join("src", "cloud-html-capture.ts"));
	});
});
