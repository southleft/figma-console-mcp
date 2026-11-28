/**
 * Real-Chrome checks for milestone 3 (skipped unless HTML_IMPORT_E2E=1 and a Chromium browser is
 * discoverable): verifyFidelity decodes Chrome's own reference screenshot, and attach mode drives a
 * real Chrome over its DevTools WebSocket. Figma is MockFigma. Every port is ephemeral (never a
 * Desktop Bridge port), and the attach-mode Chrome runs on a throwaway profile removed afterwards.
 */
import { type ChildProcess, spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import * as os from "node:os";
import * as path from "node:path";
import {
	closeAllAttachCaptures,
	createAttachCaptureBackend,
} from "../../src/core/html-import/local/attach-backend";
import { discoverBrowserCached } from "../../src/core/html-import/local/browser-discovery";
import {
	closeAllLocalCaptures,
	createLocalCaptureBackend,
} from "../../src/core/html-import/local/local-backend";
import { resetPipelineStateForTests } from "../../src/core/html-import/pipeline";
import type { CaptureBackend } from "../../src/core/html-import/types";
import { registerHtmlImportTools } from "../../src/core/html-import-tools";
import { FakeBridge, MockFigma } from "./mock-figma";
import { solidPng } from "./png-encode";

// biome-ignore lint/suspicious/noExplicitAny: tool results are untyped JSON.
type Any = any;

const PAGES = path.join(__dirname, "..", "fixtures", "html-import", "pages");
const enabled = process.env.HTML_IMPORT_E2E === "1";
const suite = enabled ? describe : describe.skip;
const FONTS = ["Regular", "Medium", "Semi Bold", "Bold", "Italic"].map((style) => ({
	family: "Inter",
	style,
}));

function tool(backend: () => CaptureBackend) {
	const figma = new MockFigma({
		fonts: FONTS,
		fileKey: "e2e-file",
		fileName: "E2E",
		// A plain white export: the comparison then measures how much of the page isn't white.
		exportPng: (node, width) =>
			solidPng(width, Math.max(1, Math.round((node.height * width) / node.width)), [255, 255, 255, 255]),
	});
	const bridge = new FakeBridge([figma]);
	const tools = new Map<string, (a: unknown) => Promise<Any>>();
	registerHtmlImportTools(
		{ registerTool: (n: string, _c: unknown, h: (a: unknown) => Promise<Any>) => tools.set(n, h) } as never,
		async () => bridge.connector(),
		{
			getCaptureBackend: backend,
			protectedLocalPorts: () => [9223, 9224, 9225, 9226, 9227, 9228, 9229, 9230, 9231, 9232],
			logger: { info: () => undefined, warn: () => undefined },
		},
	);
	const call = async (args: Record<string, unknown>) => {
		const r = await (tools.get("figma_import_html") as (a: unknown) => Promise<Any>)(args);
		return { data: JSON.parse(r.content[0].text), isError: r.isError === true };
	};
	return { call, figma, bridge };
}

suite("real Chrome: verifyFidelity and attach mode", () => {
	let executable = "";
	let site: Server;
	let siteUrl = "";
	beforeAll(async () => {
		const found = discoverBrowserCached();
		if ("error" in found) throw found.error;
		executable = found.path;
		site = createServer((req, res) => {
			const p = path.join(PAGES, decodeURIComponent((req.url ?? "/").split("?")[0] ?? "/"));
			if (!p.startsWith(PAGES) || !existsSync(p) || statSync(p).isDirectory()) {
				res.statusCode = 404;
				res.end();
				return;
			}
			res.setHeader("content-type", p.endsWith(".html") ? "text/html; charset=utf-8" : "application/octet-stream");
			res.end(readFileSync(p));
		});
		await new Promise<void>((r) => site.listen(0, "127.0.0.1", () => r()));
		siteUrl = `http://127.0.0.1:${(site.address() as AddressInfo).port}`;
	});
	afterAll(async () => {
		await closeAllLocalCaptures();
		await new Promise<void>((r) => site.close(() => r()));
	});
	beforeEach(() => resetPipelineStateForTests());

	it("scores the build against Chrome's reference screenshot (real PNG decode)", async () => {
		const { call, bridge } = tool(() => createLocalCaptureBackend({ env: {} }));
		const html = readFileSync(path.join(PAGES, "kitchen-sink.html"), "utf8");
		const r = await call({ html, viewports: [{ width: 1440 }], verifyFidelity: true, settleMs: 100 });
		expect(r.isError).toBe(false);
		expect(bridge.labels().slice(-2)).toEqual(["finalize", "export"]);
		const f = r.data.frames[0];
		expect(f.fidelity.similarity).toBeGreaterThan(0.3);
		expect(f.fidelity.similarity).toBeLessThan(1);
		// The dark footer is the part least like a white export.
		expect(f.fidelity.worstRegions[0].y).toBeGreaterThan(f.size.height * 0.6);
		expect(r.data.warnings.map((w: Any) => w.code)).not.toContain("FIDELITY_SKIPPED");
	}, 60_000);

	it("attach mode captures through a real DevTools socket and closes only its own tab", async () => {
		const profile = mkdtempSync(path.join(os.tmpdir(), "figma-html-import-attach-e2e-"));
		let chrome: ChildProcess | null = null;
		try {
			chrome = spawn(
				executable,
				["--headless=new", "--remote-debugging-port=0", `--user-data-dir=${profile}`, "--no-first-run", "--no-default-browser-check", "about:blank"],
				{ stdio: "ignore" },
			);
			let port = 0;
			for (let i = 0; i < 150 && !port; i++) {
				await new Promise((res) => setTimeout(res, 100));
				try {
					port = Number(readFileSync(path.join(profile, "DevToolsActivePort"), "utf8").split("\n")[0]);
				} catch {
					// Not written yet.
				}
			}
			expect(port).toBeGreaterThan(0);
			expect(port >= 9223 && port <= 9232).toBe(false);
			const cdp = `http://127.0.0.1:${port}`;
			const pagesBefore = ((await (await fetch(`${cdp}/json/list`)).json()) as Any[]).filter((t) => t.type === "page");
			const { call } = tool(() => createAttachCaptureBackend({ env: { FIGMA_HTML_IMPORT_CDP_URL: cdp } }));
			const r = await call({ url: `${siteUrl}/kitchen-sink.html`, viewports: [{ width: 1440 }], settleMs: 100 });
			expect(r.isError).toBe(false);
			expect(r.data.frames[0].layers).toBeGreaterThan(40);
			expect(r.data.browser).toMatch(/Chrome\/\d+/);
			await closeAllAttachCaptures();
			const pagesAfter = ((await (await fetch(`${cdp}/json/list`)).json()) as Any[]).filter((t) => t.type === "page");
			expect(pagesAfter.map((t) => t.id).sort()).toEqual(pagesBefore.map((t) => t.id).sort());
		} finally {
			chrome?.kill("SIGTERM");
			await new Promise((res) => setTimeout(res, 500));
			if (chrome && chrome.exitCode === null) chrome.kill("SIGKILL");
			rmSync(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
		}
	}, 60_000);
});
