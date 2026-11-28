/**
 * Module rules (spec §3): only fs-port.ts and exec-port.ts may touch node:fs,
 * node:child_process or node:os, and only through dynamic import() inside
 * functions, so the Cloud (Worker) bundle never loads them.
 */

import * as fs from "node:fs";
import * as path from "node:path";

const DIR = path.join(__dirname, "..", "..", "src", "core", "codeconnect");
const FORBIDDEN = /["'](?:node:)?(?:fs|fs\/promises|child_process|os)["']/;
const PORTS = new Set(["fs-port.ts", "exec-port.ts"]);

function sources(): Array<{ name: string; text: string }> {
	const out: Array<{ name: string; text: string }> = [];
	const walk = (dir: string) => {
		for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
			const p = path.join(dir, e.name);
			if (e.isDirectory()) walk(p);
			else if (e.name.endsWith(".ts")) out.push({ name: path.relative(DIR, p), text: fs.readFileSync(p, "utf8") });
		}
	};
	walk(DIR);
	return out;
}

describe("codeconnect module rules", () => {
	it("no module except fs-port.ts/exec-port.ts imports node:fs, node:child_process or node:os", () => {
		for (const { name, text } of sources()) {
			if (PORTS.has(name)) continue;
			const offending = text
				.split("\n")
				.filter((l) => /\b(?:import|require)\b/.test(l) && FORBIDDEN.test(l));
			expect({ name, offending }).toEqual({ name, offending: [] });
		}
	});

	it("the port modules use dynamic import() only", () => {
		for (const { name, text } of sources()) {
			if (!PORTS.has(name)) continue;
			const staticImports = text
				.split("\n")
				.filter((l) => /^\s*import\s[^(]*from\s/.test(l) && FORBIDDEN.test(l));
			expect({ name, staticImports }).toEqual({ name, staticImports: [] });
			expect(text).toMatch(/await import\(\/\* webpackIgnore: true \*\/ "node:/);
		}
	});

	it("source files contain no raw invisible separators or bidi controls", () => {
		const bad = [0x2028, 0x2029, 0x202a, 0x202b, 0x202c, 0x202d, 0x202e, 0x2066, 0x2067, 0x2068, 0x2069, 0xfeff].map((c) =>
			String.fromCharCode(c),
		);
		for (const { name, text } of sources()) {
			const found = bad.filter((ch) => text.includes(ch)).map((ch) => ch.charCodeAt(0).toString(16));
			expect({ name, found }).toEqual({ name, found: [] });
		}
	});
});

describe("Cloud bundle boundary (integration §2.2, §7.2 case 9)", () => {
	const ROOT = path.join(__dirname, "..", "..");
	/** Relative-import graph of an entry file (type-only imports skipped; dynamic import() literals followed). */
	function reachableFrom(entry: string): Set<string> {
		const seen = new Set<string>();
		const IMPORT = /(?:^|[\s;])(import|export)\s+(type\s+)?(?:[^'";]*?\sfrom\s*)?['"]([^'"]+)['"]|import\s*\(\s*['"]([^'"]+)['"]\s*\)/gm;
		const visit = (file: string) => {
			if (seen.has(file) || !fs.existsSync(file)) return;
			seen.add(file);
			for (const m of [...fs.readFileSync(file, "utf8").matchAll(IMPORT)]) {
				if (m[2]) continue;
				const spec = m[3] ?? m[4];
				if (!spec?.startsWith(".")) continue;
				const target = path.resolve(path.dirname(file), spec).replace(/\.js$/, ".ts");
				visit(target.endsWith(".ts") ? target : `${target}.ts`);
			}
		};
		visit(path.resolve(ROOT, entry));
		return new Set([...seen].map((f) => path.relative(ROOT, f).split(path.sep).join("/")));
	}

	it("the Cloud-registered module never reaches the process port or the CLI tools; the CLI module does", () => {
		const cloud = reachableFrom("src/core/codeconnect-tools.ts");
		expect(cloud.has("src/core/codeconnect/tool-env.ts")).toBe(true);
		for (const f of ["src/core/codeconnect/exec-port.ts", "src/core/codeconnect-cli-tools.ts", "src/core/codeconnect/cli.ts", "src/core/codeconnect/cli-workspace.ts"]) {
			expect({ f, reached: cloud.has(f) }).toEqual({ f, reached: false });
		}
		expect(reachableFrom("src/core/codeconnect-cli-tools.ts").has("src/core/codeconnect/exec-port.ts")).toBe(true);
	});
});
