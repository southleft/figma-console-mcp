/**
 * Figma node URLs: node-id normalization, parsing, building, substitutions.
 */

import {
	applyDocumentUrlSubstitutions,
	buildFigmaNodeUrl,
	normalizeNodeId,
	parseFigmaNodeUrl,
	slugify,
} from "../../src/core/codeconnect/figma-url";

describe("normalizeNodeId", () => {
	it("normalizes 42-100, 42:100, I1:2;3:4", () => {
		expect(normalizeNodeId("42-100")).toBe("42:100");
		expect(normalizeNodeId("42:100")).toBe("42:100");
		expect(normalizeNodeId("I1:2;3:4")).toBe("I1:2;3:4");
		expect(normalizeNodeId("I1-2;3-4")).toBe("I1:2;3:4");
		expect(normalizeNodeId(" 7-8 ")).toBe("7:8");
		expect(normalizeNodeId("42")).toBeNull();
		expect(normalizeNodeId("abc")).toBeNull();
		expect(normalizeNodeId("1:2;")).toBeNull();
		expect(normalizeNodeId("")).toBeNull();
	});
});

describe("parseFigmaNodeUrl", () => {
	it("parses design/file URLs", () => {
		const a = parseFigmaNodeUrl("https://www.figma.com/design/AbCdEfGhIjKlMnOpQrStUv/Acme-UI?node-id=42-100&t=abc");
		expect(a).toEqual({ ok: true, value: { fileKey: "AbCdEfGhIjKlMnOpQrStUv", nodeId: "42:100", host: "www.figma.com" } });
		const b = parseFigmaNodeUrl("https://figma.com/file/KEY123/Name?node-id=1%3A2");
		expect(b.ok && b.value).toMatchObject({ fileKey: "KEY123", nodeId: "1:2", host: "figma.com" });
		expect(b.ok && b.value.hostWarning).toBeUndefined();
	});

	it("branch URLs return main key + branchKey", () => {
		const r = parseFigmaNodeUrl("https://www.figma.com/design/MainKey123/branch/BranchKey456/Acme?node-id=3-4");
		expect(r.ok && r.value).toMatchObject({ fileKey: "MainKey123", branchKey: "BranchKey456", nodeId: "3:4" });
	});

	it("non-Figma host parses with W_URL_HOST", () => {
		const r = parseFigmaNodeUrl("https://figma.evil.example/design/Key123/x?node-id=1-2");
		expect(r.ok).toBe(true);
		if (r.ok) {
			expect(r.value.fileKey).toBe("Key123");
			expect(r.value.hostWarning?.code).toBe("W_URL_HOST");
			expect(r.value.hostWarning?.message).toContain("figma.evil.example");
		}
	});

	it("rejects http and missing node-id", () => {
		expect(parseFigmaNodeUrl("http://www.figma.com/design/Key/x?node-id=1-2").ok).toBe(false);
		const missing = parseFigmaNodeUrl("https://www.figma.com/design/Key/x");
		expect(missing.ok).toBe(false);
		if (!missing.ok) expect(missing.error).toContain("node-id");
		expect(parseFigmaNodeUrl("not a url").ok).toBe(false);
		expect(parseFigmaNodeUrl("https://www.figma.com/design/Key/x?node-id=page").ok).toBe(false);
		expect(parseFigmaNodeUrl("").ok).toBe(false);
	});

	it("keeps a null file key for URLs without /design/ or /file/", () => {
		const r = parseFigmaNodeUrl("https://www.figma.com/proto/Key/x?node-id=1-2");
		expect(r.ok && r.value.fileKey).toBeNull();
	});
});

describe("buildFigmaNodeUrl and substitutions", () => {
	it("builds URLs with slug", () => {
		expect(buildFigmaNodeUrl({ fileKey: "AbCdEfGhIjKlMnOpQrStUv", nodeId: "42:100", name: "Acme UI — Kit" })).toBe(
			"https://www.figma.com/design/AbCdEfGhIjKlMnOpQrStUv/Acme-UI-Kit?node-id=42-100",
		);
		expect(buildFigmaNodeUrl({ fileKey: "Key1234567", nodeId: "1-2" })).toBe(
			"https://www.figma.com/design/Key1234567/Untitled?node-id=1-2",
		);
		expect(slugify("Café / Básico")).toBe("Cafe-Basico");
		expect(() => buildFigmaNodeUrl({ fileKey: "bad key", nodeId: "1:2" })).toThrow();
		expect(() => buildFigmaNodeUrl({ fileKey: "Key1234567", nodeId: "x" })).toThrow();
	});

	it("applies documentUrlSubstitutions longest-first", () => {
		const subs = { Input: "TextField", InputMenu: "Combobox", "node-id=1-2": "node-id=9-9" };
		expect(applyDocumentUrlSubstitutions("https://f.com/design/K/InputMenu?node-id=1-2", subs)).toBe(
			"https://f.com/design/K/Combobox?node-id=9-9",
		);
		// First occurrence only, like String.replace with a string.
		expect(applyDocumentUrlSubstitutions("Input-Input", { Input: "X" })).toBe("X-Input");
		expect(applyDocumentUrlSubstitutions("abc", undefined)).toBe("abc");
		expect(applyDocumentUrlSubstitutions("abc", {})).toBe("abc");
	});
});
