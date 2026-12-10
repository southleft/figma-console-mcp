import { assertFigmaUrl } from "../src/browser-manager";

describe("assertFigmaUrl (cloud figma_navigate target)", () => {
	it("accepts https figma.com and www.figma.com URLs", () => {
		expect(assertFigmaUrl("https://www.figma.com/design/abc/File?node-id=1-2")).toBe(
			"https://www.figma.com/design/abc/File?node-id=1-2",
		);
		expect(assertFigmaUrl("https://figma.com/file/abc")).toBe("https://figma.com/file/abc");
		expect(assertFigmaUrl("https://WWW.FIGMA.COM./design/abc")).toContain("/design/abc");
	});

	it.each([
		"http://www.figma.com/design/abc",
		"https://example.com/",
		"https://www.figma.com.attacker.example/design/abc",
		"https://attacker.example/www.figma.com",
		"https://user:pw@www.figma.com/design/abc",
		"https://www.figma.com:8443/design/abc",
		"https://evil.figma.com/design/abc",
		"file:///etc/passwd",
		"javascript:alert(1)",
		"http://169.254.169.254/latest/meta-data/",
		"not a url",
	])("refuses %s", (url) => {
		expect(() => assertFigmaUrl(url)).toThrow(/figma/i);
	});
});
