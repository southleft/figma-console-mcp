/**
 * URL policy (html.md §13.2, §16 url-policy.test.ts), including the Local file:// root check.
 */
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync, realpathSync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { pathToFileURL } from "node:url";
import { HtmlImportError } from "../../src/core/html-import/errors";
import { createFileRootsCheck, parseFileRoots } from "../../src/core/html-import/local/file-roots";
import { validateImportArgs } from "../../src/core/html-import/schema";
import type { DohResolver } from "../../src/core/html-import/types";
import {
	DEFAULT_DOCUMENT_URL,
	createUrlPolicy,
	isBlockedHost,
	isInvalidTldHost,
	isLoopbackHost,
	normalizeHostname,
	redactUrlForLog,
	redactUrlForResult,
	redactUrlsInText,
} from "../../src/core/html-import/url-policy";

async function codeOf(p: Promise<unknown>): Promise<string> {
	try {
		await p;
	} catch (err) {
		if (err instanceof HtmlImportError) return err.code;
		throw err;
	}
	return "OK";
}

const publicResolver = jest.fn(async (_host: string) => ["93.184.216.34"]);

describe("checkTarget: schemes and credentials", () => {
	const local = createUrlPolicy({ mode: "local" });
	const cloud = createUrlPolicy({ mode: "cloud", resolveHost: publicResolver });

	it("accepts https and http URLs", async () => {
		await expect(local.checkTarget("https://example.com/a?b=1")).resolves.toMatchObject({
			kind: "url",
			origin: "https://example.com",
			hostname: "example.com",
			loopback: false,
		});
		await expect(local.checkTarget("http://example.com")).resolves.toMatchObject({ kind: "url" });
		await expect(cloud.checkTarget("https://example.com")).resolves.toMatchObject({ kind: "url" });
	});

	it.each([
		"ftp://example.com/x",
		"javascript:alert(1)",
		"data:text/html,<p>x</p>",
		"blob:https://example.com/uuid",
		"chrome://settings",
		"chrome-extension://abc/page.html",
		"devtools://devtools/bundled/inspector.html",
		"view-source:https://example.com",
		"about:blank",
		"ws://example.com/socket",
		"wss://example.com/socket",
	])("rejects %s", async (url) => {
		expect(await codeOf(local.checkTarget(url))).toBe("URL_SCHEME_NOT_ALLOWED");
		expect(await codeOf(cloud.checkTarget(url))).toBe("URL_SCHEME_NOT_ALLOWED");
	});

	it("mentions file roots only in Local Mode", async () => {
		await expect(local.checkTarget("ftp://x.com")).rejects.toThrow(/FIGMA_HTML_IMPORT_FILE_ROOTS/);
		await expect(cloud.checkTarget("ftp://x.com")).rejects.not.toThrow(/FILE_ROOTS/);
	});

	it("rejects embedded credentials in both modes", async () => {
		expect(await codeOf(local.checkTarget("https://user:pass@example.com/"))).toBe("URL_CREDENTIALS");
		expect(await codeOf(cloud.checkTarget("https://user@example.com/"))).toBe("URL_CREDENTIALS");
		expect(await codeOf(local.checkTarget("http://:pw@localhost:3000/"))).toBe("URL_CREDENTIALS");
	});

	it("rejects strings that aren't URLs", async () => {
		expect(await codeOf(local.checkTarget("example.com"))).toBe("INVALID_INPUT");
		expect(await codeOf(local.checkTarget(`https://e.com/${"a".repeat(5000)}`))).toBe("INVALID_INPUT");
	});
});

describe("checkTarget: Local allows the person's own network", () => {
	const local = createUrlPolicy({ mode: "local" });
	it.each([
		"http://localhost:3000/",
		"http://127.0.0.1:8080/",
		"http://[::1]:5173/",
		"http://app.localhost/",
		"http://10.0.0.5/",
		"http://192.168.1.20:4000/",
	])("allows %s", async (url) => {
		expect(await codeOf(local.checkTarget(url))).toBe("OK");
	});

	it("flags loopback hosts (cert errors are ignored only for them)", async () => {
		await expect(local.checkTarget("https://localhost:8443/")).resolves.toMatchObject({ loopback: true });
		await expect(local.checkTarget("https://[::1]/")).resolves.toMatchObject({ loopback: true });
		await expect(local.checkTarget("https://dev.localhost/")).resolves.toMatchObject({ loopback: true });
		await expect(local.checkTarget("https://192.168.1.2/")).resolves.toMatchObject({ loopback: false });
	});
});

describe("checkTarget: Cloud SSRF guard", () => {
	const cloud = (resolveHost: DohResolver = publicResolver) => createUrlPolicy({ mode: "cloud", resolveHost });

	it.each([
		"http://127.0.0.1/",
		"http://10.1.2.3/",
		"http://172.16.0.1/",
		"http://192.168.0.1/",
		"http://169.254.169.254/latest/meta-data/",
		"http://100.64.0.1/",
		"http://224.0.0.1/",
		"http://240.0.0.1/",
		"http://0.0.0.0/",
		"http://192.0.2.1/",
		"http://198.51.100.1/",
		"http://203.0.113.1/",
		"http://198.18.0.1/",
	])("blocks IPv4 literal %s", async (url) => {
		expect(await codeOf(cloud().checkTarget(url))).toBe("PRIVATE_ADDRESS_BLOCKED");
	});

	it.each([
		"http://[::1]/",
		"http://[fc00::1]/",
		"http://[fd12:3456::1]/",
		"http://[fe80::1]/",
		"http://[::ffff:127.0.0.1]/",
		"http://[64:ff9b::a9fe:a9fe]/",
		"http://[2002:7f00:1::]/",
	])("blocks IPv6 literal %s", async (url) => {
		expect(await codeOf(cloud().checkTarget(url))).toBe("PRIVATE_ADDRESS_BLOCKED");
	});

	it.each(["http://0x7f000001/", "http://2130706433/", "http://127.1/", "http://0177.0.0.1/"])(
		"blocks obfuscated numeric host %s",
		async (url) => {
			expect(await codeOf(cloud().checkTarget(url))).toBe("PRIVATE_ADDRESS_BLOCKED");
		},
	);

	it.each([
		"http://localhost/",
		"http://LOCALHOST/",
		"http://localhost./",
		"http://app.localhost/",
		"http://printer.local/",
		"http://db.internal/",
		"http://metadata.google.internal/computeMetadata/v1/",
		"http://router.home.arpa/",
		"http://nas.lan/",
		"http://intranet/",
	])("blocks single-label and special-use name %s", async (url) => {
		const resolver = jest.fn(async () => ["93.184.216.34"]);
		expect(await codeOf(cloud(resolver).checkTarget(url))).toBe("PRIVATE_ADDRESS_BLOCKED");
		expect(resolver).not.toHaveBeenCalled();
	});

	it("blocks a public name whose DoH answers include a private IP", async () => {
		const resolver = jest.fn(async () => ["93.184.216.34", "10.0.0.7"]);
		expect(await codeOf(cloud(resolver).checkTarget("https://rebind.example.com/"))).toBe("PRIVATE_ADDRESS_BLOCKED");
	});

	it("blocks 10.0.0.1.nip.io when DoH answers 10.0.0.1", async () => {
		const resolver = jest.fn(async (host: string) => (host === "10.0.0.1.nip.io" ? ["10.0.0.1"] : []));
		expect(await codeOf(cloud(resolver).checkTarget("http://10.0.0.1.nip.io/"))).toBe("PRIVATE_ADDRESS_BLOCKED");
		expect(resolver).toHaveBeenCalledWith("10.0.0.1.nip.io");
	});

	it("blocks IPv6 private answers too", async () => {
		const resolver = jest.fn(async () => ["2606:4700::1111", "fd00::1"]);
		expect(await codeOf(cloud(resolver).checkTarget("https://v6.example.com/"))).toBe("PRIVATE_ADDRESS_BLOCKED");
	});

	it("fails closed when DoH errors, times out, or is missing", async () => {
		const failing = jest.fn(async () => {
			throw new Error("network down");
		});
		expect(await codeOf(cloud(failing).checkTarget("https://example.com/"))).toBe("DNS_UNVERIFIED");
		const hanging = createUrlPolicy({
			mode: "cloud",
			resolveHost: () => new Promise<string[]>(() => undefined),
			dnsTimeoutMs: 20,
		});
		expect(await codeOf(hanging.checkTarget("https://example.com/"))).toBe("DNS_UNVERIFIED");
		const none = createUrlPolicy({ mode: "cloud" });
		expect(await codeOf(none.checkTarget("https://example.com/"))).toBe("DNS_UNVERIFIED");
		const garbage = createUrlPolicy({ mode: "cloud", resolveHost: async () => ["not-an-ip"] });
		expect(await codeOf(garbage.checkTarget("https://example.com/"))).toBe("DNS_UNVERIFIED");
	});

	it("treats no addresses as a name that doesn't resolve", async () => {
		const empty = createUrlPolicy({ mode: "cloud", resolveHost: async () => [] });
		const err = await empty.checkTarget("https://nope.example.com/").catch((e: HtmlImportError) => e);
		expect(err).toBeInstanceOf(HtmlImportError);
		expect((err as HtmlImportError).code).toBe("NAVIGATION_FAILED");
		expect((err as HtmlImportError).hint).toBe("Check the host name.");
	});

	it("doesn't look up public IP literals", async () => {
		const resolver = jest.fn(async () => ["10.0.0.1"]);
		expect(await codeOf(cloud(resolver).checkTarget("http://8.8.8.8/"))).toBe("OK");
		expect(resolver).not.toHaveBeenCalled();
	});
});

describe("file:// targets", () => {
	let tmp: string;
	let root: string;
	beforeAll(() => {
		tmp = realpathSync(mkdtempSync(path.join(os.tmpdir(), "html-import-roots-")));
		root = path.join(tmp, "site");
		mkdirSync(path.join(root, "sub"), { recursive: true });
		writeFileSync(path.join(root, "index.html"), "<p>hi</p>");
		writeFileSync(path.join(root, "sub", "page.html"), "<p>sub</p>");
		writeFileSync(path.join(tmp, "secret.html"), "<p>secret</p>");
		symlinkSync(path.join(tmp, "secret.html"), path.join(root, "escape.html"));
		symlinkSync(tmp, path.join(root, "parent-link"));
	});
	afterAll(() => rmSync(tmp, { recursive: true, force: true }));

	const fileUrl = (p: string): string => pathToFileURL(p).href;

	it("is rejected without roots, with the actionable message", async () => {
		const local = createUrlPolicy({ mode: "local" });
		const err = await local.checkTarget(fileUrl(path.join(root, "index.html"))).catch((e: HtmlImportError) => e);
		expect((err as HtmlImportError).code).toBe("FILE_URLS_DISABLED");
		expect((err as HtmlImportError).message).toMatch(/FIGMA_HTML_IMPORT_FILE_ROOTS/);
		expect((err as HtmlImportError).message).toMatch(/npx serve/);
	});

	it("allows files inside a root and rejects files outside", async () => {
		const local = createUrlPolicy({ mode: "local", checkFile: createFileRootsCheck([root]) });
		await expect(local.checkTarget(fileUrl(path.join(root, "index.html")))).resolves.toEqual({
			kind: "file",
			url: fileUrl(path.join(root, "index.html")),
			realPath: path.join(root, "index.html"),
		});
		expect(await codeOf(local.checkTarget(fileUrl(path.join(root, "sub", "page.html"))))).toBe("OK");
		expect(await codeOf(local.checkTarget(fileUrl(path.join(tmp, "secret.html"))))).toBe("FILE_OUTSIDE_ROOTS");
	});

	it("rejects .. and symlink escapes", async () => {
		const local = createUrlPolicy({ mode: "local", checkFile: createFileRootsCheck([root]) });
		// pathToFileURL would resolve "..", so build the URL by hand.
		expect(await codeOf(local.checkTarget(`file://${root}/sub/../../secret.html`))).toBe("FILE_OUTSIDE_ROOTS");
		expect(await codeOf(local.checkTarget(fileUrl(path.join(root, "escape.html"))))).toBe("FILE_OUTSIDE_ROOTS");
		expect(await codeOf(local.checkTarget(fileUrl(path.join(root, "parent-link", "secret.html"))))).toBe(
			"FILE_OUTSIDE_ROOTS",
		);
	});

	it("rejects a sibling folder that shares the root's prefix", async () => {
		mkdirSync(`${root}-other`, { recursive: true });
		writeFileSync(path.join(`${root}-other`, "x.html"), "x");
		const local = createUrlPolicy({ mode: "local", checkFile: createFileRootsCheck([root]) });
		expect(await codeOf(local.checkTarget(fileUrl(path.join(`${root}-other`, "x.html"))))).toBe("FILE_OUTSIDE_ROOTS");
	});

	it("rejects directories and missing files", async () => {
		const local = createUrlPolicy({ mode: "local", checkFile: createFileRootsCheck([root]) });
		expect(await codeOf(local.checkTarget(fileUrl(path.join(root, "sub"))))).toBe("INVALID_INPUT");
		expect(await codeOf(local.checkTarget(fileUrl(path.join(root, "missing.html"))))).toBe("INVALID_INPUT");
	});

	it("rejects files over 50 MB", async () => {
		const check = createFileRootsCheck(["/r"], {
			fs: {
				realpath: async (p) => p,
				stat: async () => ({ isFile: () => true, size: 50 * 1024 * 1024 + 1 }),
			},
			platform: "linux",
		});
		const local = createUrlPolicy({ mode: "local", checkFile: check });
		expect(await codeOf(local.checkTarget("file:///r/big.html"))).toBe("INVALID_INPUT");
	});

	it("is rejected in Cloud even with a checker", async () => {
		const cloud = createUrlPolicy({ mode: "cloud", resolveHost: publicResolver, checkFile: createFileRootsCheck([root]) });
		expect(await codeOf(cloud.checkTarget(fileUrl(path.join(root, "index.html"))))).toBe("URL_SCHEME_NOT_ALLOWED");
	});

	it("re-checks file: subresources against the roots", async () => {
		const local = createUrlPolicy({ mode: "local", checkFile: createFileRootsCheck([root]) });
		await expect(local.checkSubresource(fileUrl(path.join(root, "sub", "page.html")))).resolves.toEqual({ allow: true });
		await expect(local.checkSubresource(fileUrl(path.join(root, "escape.html")))).resolves.toEqual({
			allow: false,
			reason: "file-outside-roots",
		});
		await expect(createUrlPolicy({ mode: "local" }).checkSubresource(fileUrl(path.join(root, "index.html")))).resolves.toEqual({
			allow: false,
			reason: "file-disabled",
		});
	});

	it("parses FIGMA_HTML_IMPORT_FILE_ROOTS (absolute entries only)", () => {
		expect(parseFileRoots("/a:/b/c::relative:  /d  ", { delimiter: ":" })).toEqual(["/a", "/b/c", "/d"]);
		expect(parseFileRoots(undefined)).toEqual([]);
		expect(createFileRootsCheck([])).toBeUndefined();
		expect(
			parseFileRoots("C:\\site;D:\\x;rel", { delimiter: ";", isAbsolute: (p) => path.win32.isAbsolute(p) }),
		).toEqual(["C:\\site", "D:\\x"]);
	});

	it("compares Windows paths case-insensitively", async () => {
		// Windows file URLs carry the drive letter; the path is converted the Windows way whatever
		// the host OS (fileURLToPath's `windows` option).
		const check = createFileRootsCheck(["C:\\Site"], {
			fs: {
				realpath: async (p) => p,
				stat: async () => ({ isFile: () => true, size: 10 }),
			},
			platform: "win32",
		});
		const local = createUrlPolicy({ mode: "local", checkFile: check });
		expect(await codeOf(local.checkTarget("file:///c:/SITE/x.html"))).toBe("OK");
		expect(await codeOf(local.checkTarget("file://localhost/C:/Site/x.html"))).toBe("OK");
		expect(await codeOf(local.checkTarget("file:///C:/Sites2/x.html"))).toBe("FILE_OUTSIDE_ROOTS");
	});

	it("never touches the filesystem for a file URL with a host (Windows UNC shares leak NTLM credentials)", async () => {
		const calls: string[] = [];
		const check = createFileRootsCheck(["C:\\Users\\me\\Downloads"], {
			fs: {
				realpath: async (p) => {
					calls.push(p);
					return p;
				},
				stat: async () => ({ isFile: () => true, size: 10 }),
			},
			platform: "win32",
		});
		const local = createUrlPolicy({ mode: "local", checkFile: check });
		for (const url of ["file://attacker.example/share/x.html", "file://192.168.1.5/s/x.html"]) {
			calls.length = 0;
			expect(await codeOf(local.checkTarget(url))).toBe("FILE_OUTSIDE_ROOTS");
			expect(await local.checkSubresource(url.replace(".html", ".png"))).toEqual({ allow: false, reason: "file-outside-roots" });
			expect(calls).toEqual([]);
			// The check itself refuses it too, before any fs call.
			await expect((check as NonNullable<typeof check>)(url)).rejects.toMatchObject({ code: "FILE_OUTSIDE_ROOTS" });
			expect(calls).toEqual([]);
		}
	});

	it("rejects paths outside the roots before resolving them (no existence probe outside the roots)", async () => {
		const calls: string[] = [];
		const check = createFileRootsCheck(["/srv/site"], {
			fs: {
				realpath: async (p) => {
					calls.push(p);
					if (p === "/srv/site/missing.html") throw new Error("ENOENT");
					return p;
				},
				stat: async () => ({ isFile: () => true, size: 10 }),
			},
			platform: "linux",
		});
		const local = createUrlPolicy({ mode: "local", checkFile: check });
		expect(await codeOf(local.checkTarget("file:///etc/hosts"))).toBe("FILE_OUTSIDE_ROOTS");
		expect(await codeOf(local.checkTarget("file:///etc/no-such-file"))).toBe("FILE_OUTSIDE_ROOTS");
		expect(calls.filter((c) => c.startsWith("/etc"))).toEqual([]);
		expect(await codeOf(local.checkTarget("file:///srv/site/missing.html"))).toBe("INVALID_INPUT");
		expect(await codeOf(local.checkTarget("file:///srv/site/a/../b.html"))).toBe("OK");
	});
});

describe("baseUrl and the synthetic document origin", () => {
	it("validates baseUrl like a target, without file:", async () => {
		const local = createUrlPolicy({ mode: "local" });
		await expect(local.checkBaseUrl("http://localhost:3000/app/")).resolves.toMatchObject({ kind: "url" });
		expect(await codeOf(local.checkBaseUrl("file:///tmp/"))).toBe("URL_SCHEME_NOT_ALLOWED");
		expect(await codeOf(local.checkBaseUrl("javascript:void 0"))).toBe("URL_SCHEME_NOT_ALLOWED");
		const cloud = createUrlPolicy({ mode: "cloud", resolveHost: publicResolver });
		expect(await codeOf(cloud.checkBaseUrl("http://localhost:3000/"))).toBe("PRIVATE_ADDRESS_BLOCKED");
	});

	it("defaults the document URL to https://html-import.invalid/", () => {
		expect(DEFAULT_DOCUMENT_URL).toBe("https://html-import.invalid/");
		const req = validateImportArgs({ html: "<p>x</p>" }, { mode: "local" });
		expect(req.target).toEqual({ kind: "html", html: "<p>x</p>", documentUrl: "https://html-import.invalid/" });
	});

	it("fails *.invalid subresources without calling the resolver", async () => {
		const resolver = jest.fn(async () => ["93.184.216.34"]);
		const cloud = createUrlPolicy({ mode: "cloud", resolveHost: resolver });
		await expect(cloud.checkSubresource("https://html-import.invalid/logo.png")).resolves.toEqual({
			allow: false,
			reason: "invalid-host",
		});
		await expect(cloud.checkSubresource("https://cdn.invalid/x.css")).resolves.toEqual({
			allow: false,
			reason: "invalid-host",
		});
		const local = createUrlPolicy({ mode: "local" });
		await expect(local.checkSubresource("https://html-import.invalid/logo.png")).resolves.toEqual({
			allow: false,
			reason: "invalid-host",
		});
		expect(resolver).not.toHaveBeenCalled();
	});
});

describe("checkSubresource", () => {
	it("allows data: and blob:", async () => {
		const cloud = createUrlPolicy({ mode: "cloud", resolveHost: publicResolver });
		await expect(cloud.checkSubresource("data:image/png;base64,AAAA")).resolves.toEqual({ allow: true });
		await expect(cloud.checkSubresource("blob:https://example.com/123")).resolves.toEqual({ allow: true });
	});

	it("Local lets every http(s) host through", async () => {
		const local = createUrlPolicy({ mode: "local" });
		await expect(local.checkSubresource("http://169.254.169.254/")).resolves.toEqual({ allow: true });
		await expect(local.checkSubresource("http://localhost:3000/a.js")).resolves.toEqual({ allow: true });
	});

	it("Cloud blocks private hosts, including a redirect hop to the metadata IP", async () => {
		const cloud = createUrlPolicy({ mode: "cloud", resolveHost: publicResolver });
		await expect(cloud.checkSubresource("http://169.254.169.254/latest/meta-data/")).resolves.toEqual({
			allow: false,
			reason: "private-address",
		});
		await expect(cloud.checkSubresource("https://cdn.example.com/a.png")).resolves.toEqual({ allow: true });
	});

	it("caches DoH answers per host and shares an in-flight lookup", async () => {
		const resolver = jest.fn(async () => ["93.184.216.34"]);
		const cloud = createUrlPolicy({ mode: "cloud", resolveHost: resolver });
		await Promise.all([
			cloud.checkSubresource("https://cdn.example.com/a.png"),
			cloud.checkSubresource("https://cdn.example.com/b.png"),
		]);
		await cloud.checkSubresource("https://CDN.example.com./c.png");
		expect(resolver).toHaveBeenCalledTimes(1);
	});

	it("blocks hosts past the per-capture DNS cap", async () => {
		const cloud = createUrlPolicy({ mode: "cloud", resolveHost: publicResolver, maxDnsHosts: 2 });
		await cloud.checkSubresource("https://a.example.com/");
		await cloud.checkSubresource("https://b.example.com/");
		await expect(cloud.checkSubresource("https://c.example.com/")).resolves.toEqual({
			allow: false,
			reason: "dns-host-cap",
		});
		// Already-known hosts still work.
		await expect(cloud.checkSubresource("https://a.example.com/x")).resolves.toEqual({ allow: true });
	});

	it("fails closed on DoH errors and blocks odd schemes", async () => {
		const cloud = createUrlPolicy({
			mode: "cloud",
			resolveHost: async () => {
				throw new Error("x");
			},
		});
		await expect(cloud.checkSubresource("https://example.com/")).resolves.toEqual({
			allow: false,
			reason: "dns-unverified",
		});
		await expect(cloud.checkSubresource("chrome-extension://abc/x.js")).resolves.toEqual({
			allow: false,
			reason: "scheme",
		});
		await expect(cloud.checkSubresource("not a url")).resolves.toEqual({ allow: false, reason: "invalid-url" });
	});
});

describe("host helpers", () => {
	it("normalizes hostnames", () => {
		expect(normalizeHostname("LOCALHOST.")).toBe("localhost");
		expect(normalizeHostname("[::1]")).toBe("::1");
		expect(isInvalidTldHost("html-import.invalid")).toBe(true);
		expect(isInvalidTldHost("invalid.example.com")).toBe(false);
		expect(isBlockedHost("example.com")).toBe(false);
		expect(isBlockedHost("")).toBe(true);
		expect(isLoopbackHost("127.0.0.2")).toBe(true);
	});
});

describe("redaction", () => {
	it("redactUrlForLog keeps the origin only", () => {
		expect(redactUrlForLog("https://user:pw@example.com:8443/path/x?token=SECRET#frag")).toBe("https://example.com:8443");
		expect(redactUrlForLog("file:///Users/me/site/index.html")).toBe("file://");
		expect(redactUrlForLog("data:text/html,<p>secret</p>")).toBe("data:");
		expect(redactUrlForLog("not a url")).toBe("invalid-url");
	});

	it("redactUrlForResult drops userinfo, query and hash", () => {
		expect(redactUrlForResult("https://user:pw@example.com/a/b?token=SECRET#h")).toBe("https://example.com/a/b");
		expect(redactUrlForResult("http://localhost:3000/")).toBe("http://localhost:3000/");
		expect(redactUrlForResult("file:///srv/site/index.html?x=1")).toBe("file:///srv/site/index.html");
		expect(redactUrlForResult("::")).toBe("");
	});

	it("redactUrlsInText reduces every URL in a stderr sample to its origin", () => {
		const sample = [
			"[1:2:ERROR:net] Failed to load https://api.example.com/v1/data?token=SECRET&x=1 (net::ERR_FAILED)",
			"[3:4:INFO] redirect to http://user:pass@10.0.0.1:8080/admin?key=SECRET2",
			"opening file:///Users/me/private/notes.html?q=SECRET3 and ws://localhost:9223/socket?t=SECRET4",
			"(see https://docs.example.com/a_(b)?sig=SECRET5)",
		].join("\n");
		const out = redactUrlsInText(sample);
		expect(out).not.toMatch(/SECRET/);
		expect(out).not.toMatch(/pass/);
		expect(out).not.toMatch(/notes\.html/);
		expect(out).toContain("https://api.example.com (net::ERR_FAILED)");
		expect(out).toContain("http://10.0.0.1:8080");
		expect(out).toContain("file://");
		expect(out).toContain("ws://localhost:9223");
	});
});
