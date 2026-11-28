/**
 * Input schema, cross-field validation, defaults and Cloud clamps (html.md §2.3, §2.6).
 */
import { z } from "zod";
import { HtmlImportError } from "../../src/core/html-import/errors";
import { LIMITS, defaultViewportHeight } from "../../src/core/html-import/limits";
import {
	buildImportHtmlInput,
	importHtmlInput,
	importHtmlInputCloud,
	validateImportArgs,
} from "../../src/core/html-import/schema";
import { WarningCollector } from "../../src/core/html-import/warnings";

// Same conversion the MCP SDK applies to tool schemas.
const toJson = (schema: z.ZodType) => z.toJSONSchema(schema, { target: "draft-7", io: "input" }) as Record<string, any>;

function walk(node: unknown, visit: (n: Record<string, any>, path: string) => void, path = "root"): void {
	if (Array.isArray(node)) {
		node.forEach((child, i) => walk(child, visit, `${path}[${i}]`));
		return;
	}
	if (typeof node !== "object" || node === null) return;
	const obj = node as Record<string, any>;
	visit(obj, path);
	for (const [k, v] of Object.entries(obj)) walk(v, visit, `${path}.${k}`);
}

function invalid(raw: unknown, mode: "local" | "cloud" = "local"): HtmlImportError {
	try {
		validateImportArgs(raw, { mode });
	} catch (err) {
		if (err instanceof HtmlImportError) return err;
		throw err;
	}
	throw new Error("expected INVALID_INPUT");
}

describe("schema is Gemini-safe", () => {
	it.each([
		["local", importHtmlInput],
		["cloud", importHtmlInputCloud],
	] as const)("%s schema has no empty, propertyNames or object-union nodes", (_mode, schema) => {
		const json = toJson(schema);
		expect(json.type).toBe("object");
		expect(Object.keys(json.properties).length).toBeGreaterThan(20);
		const problems: string[] = [];
		walk(json, (n, path) => {
			if (path.endsWith(".not")) return;
			if ("propertyNames" in n) problems.push(`propertyNames at ${path}`);
			const isProps = path.endsWith(".properties");
			if (!isProps) {
				const structural = ["type", "anyOf", "oneOf", "allOf", "properties", "items", "enum", "const", "$ref"];
				const keys = Object.keys(n);
				if (!structural.some((k) => keys.includes(k)) && keys.every((k) => k === "$schema" || k === "description" || k === "default")) {
					problems.push(`empty schema at ${path}`);
				}
			}
			for (const key of ["anyOf", "oneOf"]) {
				const branches = n[key];
				if (Array.isArray(branches) && branches.filter((b: any) => b?.type === "object").length > 1) {
					problems.push(`object union at ${path}`);
				}
			}
		});
		expect(problems).toEqual([]);
	});

	it("caps every string and array", () => {
		const json = toJson(importHtmlInput);
		const uncapped: string[] = [];
		walk(json, (n, path) => {
			if (n.type === "string" && n.maxLength === undefined && n.enum === undefined) uncapped.push(path);
			if (n.type === "array" && n.maxItems === undefined) uncapped.push(path);
			if ((n.type === "number" || n.type === "integer") && (n.maximum === undefined || n.minimum === undefined)) {
				uncapped.push(path);
			}
		});
		expect(uncapped).toEqual([]);
	});

	it("Cloud leaves out fileKey and the file:// wording", () => {
		const cloud = toJson(importHtmlInputCloud);
		const local = toJson(importHtmlInput);
		expect(local.properties.fileKey).toBeDefined();
		expect(cloud.properties.fileKey).toBeUndefined();
		expect(JSON.stringify(cloud)).not.toMatch(/file:\/\//);
		expect(local.properties.url.description).toMatch(/file:\/\//);
		expect(buildImportHtmlInput({ isRemoteMode: true }).shape).not.toHaveProperty("fileKey");
	});

	it("uses Cloud defaults for the values whose Local default exceeds a Cloud cap", () => {
		const cloud = importHtmlInputCloud.parse({ url: "https://example.com" });
		expect(cloud.maxLayers).toBe(3000);
		expect(cloud.totalTimeoutMs).toBe(240_000);
		const local = importHtmlInput.parse({ url: "https://example.com" });
		expect(local.maxLayers).toBe(4000);
		expect(local.totalTimeoutMs).toBe(300_000);
	});
});

describe("validateImportArgs: cross-field rules", () => {
	it("needs exactly one of url and html", () => {
		expect(invalid({}).message).toMatch(/Pass url or html\./);
		expect(invalid({ url: "https://a.com", html: "<p/>" }).message).toMatch(/not both/);
		expect(invalid({ url: "   " }).message).toMatch(/Pass url or html/);
	});

	it("allows baseUrl only with html", () => {
		expect(invalid({ url: "https://a.com", baseUrl: "https://a.com/" }).message).toMatch(/baseUrl only applies with html/);
		const req = validateImportArgs({ html: "<p/>", baseUrl: " http://localhost:3000/ " }, { mode: "local" });
		expect(req.target).toEqual({
			kind: "html",
			html: "<p/>",
			baseUrl: "http://localhost:3000/",
			documentUrl: "http://localhost:3000/",
		});
	});

	it("requires the fields each action type needs", () => {
		const err = invalid({
			url: "https://a.com",
			actions: [
				{ type: "click" },
				{ type: "type", selector: "#q" },
				{ type: "press" },
				{ type: "wait" },
				{ type: "scrollTo" },
				{ type: "hover", selector: "  " },
			],
		});
		expect(err.code).toBe("INVALID_INPUT");
		expect(err.message).toContain("actions[0] (click) needs a selector.");
		expect(err.message).toContain("actions[1] (type) needs a selector and text.");
		expect(err.message).toContain("actions[2] (press) needs a key.");
		expect(err.message).toContain("actions[3] (wait) needs ms.");
		expect(err.message).toContain("actions[4] (scrollTo) needs a selector or y.");
		expect(err.message).toContain("actions[5] (hover) needs a selector.");
	});

	it("accepts complete actions and fills the waitFor timeout", () => {
		const req = validateImportArgs(
			{
				url: "https://a.com",
				actions: [
					{ type: "type", selector: "#q", text: "" },
					{ type: "scrollTo", y: 400 },
					{ type: "waitFor", selector: ".menu" },
					{ type: "press", key: "Escape" },
				],
			},
			{ mode: "local" },
		);
		expect(req.actions).toEqual([
			{ type: "type", selector: "#q", text: "" },
			{ type: "scrollTo", y: 400 },
			{ type: "waitFor", selector: ".menu", timeoutMs: 5000 },
			{ type: "press", key: "Escape" },
		]);
	});

	it("limits selectors × viewports per mode", () => {
		const selectors = Array.from({ length: 11 }, (_, i) => `#s${i}`);
		const viewports = [{ width: 1440 }, { width: 768 }, { width: 390 }, { width: 1024 }];
		expect(invalid({ url: "https://a.com", selectors, viewports }).message).toContain(
			"Too many frames: 11 selectors × 4 viewports = 44; the limit is 40.",
		);
		expect(invalid({ url: "https://a.com", selectors: ["a", "b", "c", "d"], viewports: viewports.slice(0, 2) }, "cloud").message).toContain(
			"the limit is 6",
		);
		expect(() => validateImportArgs({ url: "https://a.com", selectors: ["a", "b", "c"], viewports: viewports.slice(0, 2) }, { mode: "cloud" })).not.toThrow();
	});

	it("rejects empty designSystem.sources and duplicate fontMap entries", () => {
		const err = invalid({
			url: "https://a.com",
			designSystem: { sources: [] },
			fontMap: [
				{ from: "Söhne", to: "Inter" },
				{ from: "söhne ", to: "Roboto" },
			],
		});
		expect(err.message).toContain("designSystem.sources can't be empty");
		expect(err.message).toContain("fontMap has 'söhne ' more than once.");
	});

	it("needs totalTimeoutMs ≥ timeoutMs", () => {
		expect(invalid({ url: "https://a.com", timeoutMs: 120_000, totalTimeoutMs: 60_000 }).message).toContain(
			"totalTimeoutMs (60000) must be at least timeoutMs (120000).",
		);
	});

	it("lists every problem at once, including schema violations", () => {
		const err = invalid({ html: "<p/>", baseUrl: "x", viewports: [{ width: 100 }], maxHeight: 5, actions: [{ type: "wait" }] });
		expect(err.message).toMatch(/viewports\[0\]\.width/);
		expect(err.message).toMatch(/maxHeight/);
		const many = invalid({ url: "https://a.com", actions: Array.from({ length: 20 }, () => ({ type: "click" })) });
		expect(many.message).toContain("actions[19] (click) needs a selector.");
	});

	it("rejects oversized inputs at the schema", () => {
		expect(invalid({ url: `https://a.com/${"x".repeat(5000)}` }).message).toMatch(/url/);
		expect(invalid({ url: "https://a.com", selectors: Array.from({ length: 21 }, () => "a") }).message).toMatch(/selectors/);
		expect(invalid({ url: "https://a.com", placement: { x: 1e9 } }).message).toMatch(/placement\.x/);
	});
});

describe("validateImportArgs: defaults", () => {
	it("resolves the spec defaults", () => {
		const req = validateImportArgs({ url: " https://example.com/ " }, { mode: "local" });
		expect(req).toMatchObject({
			mode: "local",
			target: { kind: "url", url: "https://example.com/" },
			viewports: [{ width: 1440, height: 900, name: "1440", deviceScaleFactor: 1, mobile: false }],
			fullPage: true,
			expandScrollContainers: false,
			maxHeight: 16_000,
			colorScheme: "light",
			selectors: [],
			selectorAll: false,
			exclude: [],
			hideOverlays: true,
			settleMs: 500,
			actions: [],
			javascript: true,
			freezeAnimations: true,
			autoLayout: "exact",
			simplify: "safe",
			images: "embed",
			rasterizeUnsupported: true,
			maxLayers: 4000,
			includeReferenceScreenshot: false,
			verifyFidelity: false,
			fontFallback: "Inter",
			fontMap: [],
			placement: { section: true },
			timeoutMs: 45_000,
			totalTimeoutMs: 300_000,
			onError: "cleanup",
			dryRun: false,
			designSystem: {
				mode: "bind",
				sources: ["local"],
				allowLibraryImport: false,
				colorTolerance: 1,
				lengthTolerance: 0.5,
				bindSizes: false,
				bindOnNameMatch: false,
				textStyles: true,
				effectStyles: true,
				modes: [],
				maxLibraryVariables: 500,
			},
		});
		expect(req.limits).toBe(LIMITS.local);
		expect(req.fileKey).toBeUndefined();
	});

	it("derives viewport height, mobile and scale from the width", () => {
		expect(defaultViewportHeight(1024)).toBe(900);
		expect(defaultViewportHeight(1023)).toBe(1024);
		expect(defaultViewportHeight(768)).toBe(1024);
		expect(defaultViewportHeight(767)).toBe(844);
		const req = validateImportArgs(
			{ url: "https://a.com", viewports: [{ width: 390 }, { width: 800, name: "Tablet" }, { width: 500, mobile: false, deviceScaleFactor: 3 }] },
			{ mode: "local" },
		);
		expect(req.viewports).toEqual([
			{ width: 390, height: 844, name: "390", deviceScaleFactor: 2, mobile: true },
			{ width: 800, height: 1024, name: "Tablet", deviceScaleFactor: 1, mobile: false },
			{ width: 500, height: 844, name: "500", deviceScaleFactor: 3, mobile: false },
		]);
	});

	it("detects file targets and keeps placement", () => {
		const req = validateImportArgs(
			{ url: "FILE:///srv/site/index.html", placement: { parentId: "1:2", x: 10, y: -20, name: " Home " }, fileKey: "abc" },
			{ mode: "local" },
		);
		expect(req.target).toEqual({ kind: "file", url: "FILE:///srv/site/index.html" });
		expect(req.placement).toEqual({ parentId: "1:2", x: 10, y: -20, section: false, name: "Home" });
		expect(req.fileKey).toBe("abc");
	});

	it("dedupes designSystem.sources", () => {
		const req = validateImportArgs({ url: "https://a.com", designSystem: { sources: ["library", "library"] } }, { mode: "local" });
		expect(req.designSystem.sources).toEqual(["library"]);
	});
});

describe("validateImportArgs: Cloud clamps", () => {
	it("clamps asked-for values above Cloud caps with CLAMPED warnings", () => {
		const warnings = new WarningCollector();
		const req = validateImportArgs(
			{ url: "https://a.com", timeoutMs: 120_000, totalTimeoutMs: 600_000, maxLayers: 8000 },
			{ mode: "cloud", warnings },
		);
		expect(req.timeoutMs).toBe(50_000);
		expect(req.totalTimeoutMs).toBe(240_000);
		expect(req.maxLayers).toBe(3000);
		expect(req.limits).toBe(LIMITS.cloud);
		const [w] = warnings.list();
		expect(w).toMatchObject({ code: "CLAMPED", count: 3 });
		expect(w?.examples).toEqual(["maxLayers: 8000 → 3000", "timeoutMs: 120000 → 50000", "totalTimeoutMs: 600000 → 240000"]);
	});

	it("clamps the Local defaults silently", () => {
		const warnings = new WarningCollector();
		const req = validateImportArgs(
			{ url: "https://a.com", maxLayers: 4000, totalTimeoutMs: 300_000 },
			{ mode: "cloud", warnings },
		);
		expect(req.maxLayers).toBe(3000);
		expect(req.totalTimeoutMs).toBe(240_000);
		expect(warnings.size).toBe(0);
	});

	it("never clamps in Local", () => {
		const warnings = new WarningCollector();
		const req = validateImportArgs({ url: "https://a.com", timeoutMs: 180_000, maxLayers: 12_000 }, { mode: "local", warnings });
		expect(req.timeoutMs).toBe(180_000);
		expect(req.maxLayers).toBe(12_000);
		expect(warnings.size).toBe(0);
	});

	it("checks totalTimeoutMs ≥ timeoutMs after clamping", () => {
		expect(() =>
			validateImportArgs({ url: "https://a.com", timeoutMs: 100_000, totalTimeoutMs: 60_000 }, { mode: "cloud" }),
		).not.toThrow();
	});

	it("drops a fileKey in Cloud (no such field there, as the v1 SDK also strips it): one paired file", () => {
		const req = validateImportArgs({ url: "https://a.com", fileKey: "abc" }, { mode: "cloud" });
		expect(req.fileKey).toBeUndefined();
		expect(validateImportArgs({ url: "https://a.com", fileKey: "abc" }, { mode: "local" }).fileKey).toBe("abc");
	});

	it.each([
		["https://Example.com", "https://example.com/"],
		["http://localhost:3000", "http://localhost:3000/"],
		["https://example.com/a/../b/", "https://example.com/b/"],
	])("html + baseUrl %s navigates to the canonical %s", (baseUrl, canonical) => {
		const req = validateImportArgs({ html: "<p>x</p>", baseUrl }, { mode: "local" });
		expect(req.target).toMatchObject({ kind: "html", baseUrl, documentUrl: canonical });
	});
});
