/**
 * Glob → RegExp (node-glob / minimatch semantics for the subset configs use).
 */

import {
	compileGlob,
	compileGlobDetailed,
	createMatcher,
	escapeGlobLiteral,
	matches,
	staticPrefix,
} from "../../src/core/codeconnect/glob";

const m = (pattern: string, path: string, dot = false) => compileGlob(pattern, { dot }).test(path);

describe("compileGlob", () => {
	it("**/*.figma.ts", () => {
		expect(m("**/*.figma.ts", "Button.figma.ts")).toBe(true);
		expect(m("**/*.figma.ts", "src/a/b/Button.figma.ts")).toBe(true);
		expect(m("**/*.figma.ts", "src/Button.figma.tsx")).toBe(false);
		expect(m("**/*.figma.ts", "src/Button.figma.batch.ts")).toBe(false);
	});

	it("src/**", () => {
		expect(m("src/**", "src/a.ts")).toBe(true);
		expect(m("src/**", "src/a/b/c.ts")).toBe(true);
		expect(m("src/**", "src")).toBe(false);
		expect(m("src/**", "lib/a.ts")).toBe(false);
		expect(m("src/**/*.ts", "src/a.ts")).toBe(true);
		expect(m("a/**/b/*.ts", "a/b/c.ts")).toBe(true);
		expect(m("a/**/b/*.ts", "a/x/y/b/c.ts")).toBe(true);
		expect(m("**", "a/b/c")).toBe(true);
	});

	it("{a,b}", () => {
		expect(m("**/*.{tsx,jsx}", "src/A.tsx")).toBe(true);
		expect(m("**/*.{tsx,jsx}", "src/A.jsx")).toBe(true);
		expect(m("**/*.{tsx,jsx}", "src/A.ts")).toBe(false);
		expect(m("{src,lib}/**/*.figma.ts", "lib/x/y.figma.ts")).toBe(true);
		expect(m("{src,lib}/**/*.figma.ts", "app/y.figma.ts")).toBe(false);
		expect(m("src/a{b,c}d/*.ts", "src/acd/x.ts")).toBe(true);
		expect(m("src/{a}/x.ts", "src/{a}/x.ts")).toBe(true);
		expect(m("src/x.{ts,js}{,x}", "src/x.jsx")).toBe(true);
	});

	it("?", () => {
		expect(m("src/?.ts", "src/a.ts")).toBe(true);
		expect(m("src/?.ts", "src/ab.ts")).toBe(false);
		expect(m("src/?.ts", "src//.ts")).toBe(false);
	});

	it("[ab]", () => {
		expect(m("src/[ab].ts", "src/a.ts")).toBe(true);
		expect(m("src/[ab].ts", "src/c.ts")).toBe(false);
		expect(m("src/[!ab].ts", "src/c.ts")).toBe(true);
		expect(m("src/[!ab].ts", "src/a.ts")).toBe(false);
		expect(m("src/[a-c].ts", "src/b.ts")).toBe(true);
		expect(m("src/[unclosed.ts", "src/[unclosed.ts")).toBe(true);
	});

	it("dot-segment rules", () => {
		expect(m("**/*.figma.ts", ".storybook/B.figma.ts")).toBe(false);
		expect(m("**/*.figma.ts", "src/.hidden/B.figma.ts")).toBe(false);
		expect(m("*.ts", ".x.ts")).toBe(false);
		expect(m(".storybook/**/*.ts", ".storybook/a/x.ts")).toBe(true);
		expect(m("**/.storybook/*.ts", "a/.storybook/x.ts")).toBe(true);
		expect(m("src/.*.ts", "src/.x.ts")).toBe(true);
		// Exclude patterns use node-glob's ignore semantics (dot: true).
		expect(m("**/__test__/**", "a/.cache/__test__/x.ts", true)).toBe(true);
		expect(m("**/__test__/**", "a/.cache/__test__/x.ts", false)).toBe(false);
	});

	it("leading slash", () => {
		expect(m("/src/**/*.ts", "src/a.ts")).toBe(true);
		expect(m("//src/*.ts", "src/a.ts")).toBe(true);
		expect(m("./src/*.ts", "src/a.ts")).toBe(true);
	});

	it("escapes", () => {
		expect(m("src/\\*.ts", "src/*.ts")).toBe(true);
		expect(m("src/\\*.ts", "src/a.ts")).toBe(false);
		expect(m("src/a+b(c).ts", "src/a+b(c).ts")).toBe(true);
		expect(m("src/a.ts", "src/aXts")).toBe(false);
		expect(m("src/", "src/a.ts")).toBe(false);
	});

	it("extglob → W_GLOB_UNSUPPORTED", () => {
		for (const p of ["src/@(a|b).ts", "src/+(a).ts", "src/!(a).ts", "src/*(a).ts", "src/?(a).ts"]) {
			const c = compileGlobDetailed(p);
			expect(c.unsupported.length).toBeGreaterThan(0);
			expect(c.unsupported[0]).toContain("extglob");
		}
		// Matched literally.
		expect(m("src/@(a|b).ts", "src/@(a|b).ts")).toBe(true);
		expect(m("src/@(a|b).ts", "src/a.ts")).toBe(false);
		expect(compileGlobDetailed("src/{a,{b,c}}.ts").unsupported[0]).toContain("nested braces");
		expect(m("src/{a,{b,c}}.ts", "src/{a,{b,c}}.ts")).toBe(true);
		expect(compileGlobDetailed("src/{1..3}.ts").unsupported[0]).toContain("range");
		expect(compileGlobDetailed("src/[[:alpha:]].ts").unsupported[0]).toContain("POSIX");
		expect(compileGlobDetailed("**/*.figma.ts").unsupported).toEqual([]);
	});

	it("rejects oversized patterns", () => {
		expect(() => compileGlob("a".repeat(513))).toThrow(expect.objectContaining({ code: "CC_INPUT_TOO_LARGE" }));
		expect(() => createMatcher(Array(101).fill("*.ts"), [])).toThrow(expect.objectContaining({ code: "CC_INPUT_TOO_LARGE" }));
	});
});

describe("createMatcher / matches", () => {
	it("applies include then exclude", () => {
		const matcher = createMatcher(["**/*.figma.ts"], ["node_modules/**", "**/__test__/**"]);
		expect(matcher.test("src/A.figma.ts")).toBe(true);
		expect(matcher.test("node_modules/x/A.figma.ts")).toBe(false);
		expect(matcher.test("src/__test__/A.figma.ts")).toBe(false);
		expect(matcher.test("./src/A.figma.ts")).toBe(true);
		expect(matches("src/a.ts", ["src/*.ts"], [])).toBe(true);
		expect(matches("src/a.ts", [], [])).toBe(false);
	});
});

describe("escapeGlobLiteral", () => {
	it("round-trips: compileGlob(escapeGlobLiteral(p)) matches exactly p", () => {
		const paths = [
			"src/app/(group)/[id]/Page.figma.ts",
			"src/a+b/@scope/x!.figma.ts",
			"w/{x,y}/z?.figma.ts",
			".storybook/B.figma.ts",
			"src/a\\b/c*.figma.ts",
			"src/plain/Button.figma.ts",
		];
		for (const p of paths) {
			const re = compileGlob(escapeGlobLiteral(p));
			expect(re.test(p)).toBe(true);
			for (const other of paths) if (other !== p) expect(re.test(other)).toBe(false);
		}
		expect(escapeGlobLiteral("src/(group)/[id].ts")).toBe("src/\\(group\\)/\\[id\\].ts");
		// A "*" path segment would otherwise match its siblings.
		expect(compileGlob(escapeGlobLiteral("src/*/x.ts")).test("src/a/x.ts")).toBe(false);
	});
});

describe("staticPrefix", () => {
	it("returns the leading literal folders", () => {
		expect(staticPrefix("src/**/*.figma.ts")).toBe("src");
		expect(staticPrefix("packages/web/src/*.figma.ts")).toBe("packages/web/src");
		expect(staticPrefix("**/*.figma.ts")).toBe("");
		expect(staticPrefix("./src/{a,b}/x.ts")).toBe("src");
	});
});

describe("review fixes: no backtracking blowup", () => {
	it("many stars in one segment, or stars between literals, match in linear time with minimatch's answers", () => {
		const longName = `src/${"a".repeat(40)}.tsx`;
		const started = Date.now();
		expect(m("src/********.figma.ts", longName)).toBe(false);
		expect(m(`src/${"*".repeat(200)}.figma.ts`, longName)).toBe(false);
		expect(m("src/*a*a*a*a*a*a*a*a*a*.figma.ts", longName)).toBe(false);
		expect(m(`src/${"*-".repeat(100)}*.figma.ts`, `src/${"-".repeat(60)}.tsx`)).toBe(false);
		const matcher = createMatcher(["src/*********.figma.ts"], []);
		for (let i = 0; i < 2000; i++) matcher.test(`src/${"b".repeat(50)}${i}.tsx`);
		// A backtracking regex needed seconds to hours for these; generous for loaded CI.
		expect(Date.now() - started).toBeLessThan(30_000);
		// Same answers as before on matching inputs.
		expect(m("src/********.figma.ts", "src/Button.figma.ts")).toBe(true);
		expect(m("src/*a*b*.ts", "src/xaybz.ts")).toBe(true);
		expect(m("src/*a*b*.ts", "src/xbya.ts")).toBe(false);
		expect(m("src/?*.ts", "src/.x.ts")).toBe(false);
		expect(m("src/?*.ts", "src/.x.ts", true)).toBe(true);
		expect(m("src/[ab]*.ts", "src/b1.ts")).toBe(true);
		expect(m("src/[!ab]*.ts", "src/b1.ts")).toBe(false);
		expect(m("**/x/**/*.ts", "a/x/b/c/d.ts")).toBe(true);
		expect(m("**/x/**/*.ts", "a/.x/b/d.ts")).toBe(false);
	});
});
