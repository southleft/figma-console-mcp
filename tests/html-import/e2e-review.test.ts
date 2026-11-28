/**
 * Real-Chrome checks for the 2026-11-28 review fixes, and the spec's named e2e cases (html.md §16)
 * that had fixtures but no test: csp.html, tojson.html, app-shell.html, transform-fixed.html,
 * structural.html. Skipped unless HTML_IMPORT_E2E=1 and a Chromium browser is discoverable.
 *
 * Every case runs the repo's real Local backend (launched Chrome over the pipe) against fixture
 * pages or a throwaway 127.0.0.1 server, so what is asserted is what Chrome really does: popups
 * and speculation-rules prefetches never reach the network, a socket to a protected port by any
 * host name never connects, typing never lands in a password field through focus tricks, the
 * provided HTML is used whatever form baseUrl takes, JavaScript dialogs don't hang the capture.
 * The last block checks that every error and cancel path leaves no Chrome process, no temporary
 * profile and no live session behind.
 */
import { existsSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import * as os from "node:os";
import * as path from "node:path";
import { WebSocketServer } from "ws";
import { captureViewport } from "../../src/core/html-import/capture-viewport";
import { HtmlImportError } from "../../src/core/html-import/errors";
import { DEFAULT_DOCUMENT_URL, LIMITS } from "../../src/core/html-import/limits";
import { discoverBrowserCached } from "../../src/core/html-import/local/browser-discovery";
import {
	liveChromeCountForTests,
	PROFILE_PREFIX,
} from "../../src/core/html-import/local/chrome-process";
import {
	closeAllLocalCaptures,
	createLocalCaptureBackend,
	liveLocalSessionCountForTests,
} from "../../src/core/html-import/local/local-backend";
import { resetPipelineStateForTests } from "../../src/core/html-import/pipeline";
import type {
	ActionSpec,
	CaptureSession,
	LoadTarget,
	RawCapture,
} from "../../src/core/html-import/types";
import { createUrlPolicy } from "../../src/core/html-import/url-policy";
import { WarningCollector } from "../../src/core/html-import/warnings";
import { registerHtmlImportTools } from "../../src/core/html-import-tools";
import { FakeBridge, MockFigma } from "./mock-figma";

// biome-ignore lint/suspicious/noExplicitAny: tool results are untyped JSON.
type Any = any;

const PAGES = path.join(__dirname, "..", "fixtures", "html-import", "pages");
const enabled = process.env.HTML_IMPORT_E2E === "1";
const suite = enabled ? describe : describe.skip;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** A 127.0.0.1 server: path → HTML, logging every request path. */
async function server(routes: Record<string, string>): Promise<{ url: string; hits: string[]; close: () => Promise<void> }> {
	const hits: string[] = [];
	const s: Server = createServer((req, res) => {
		hits.push(req.url ?? "");
		const body = routes[req.url ?? ""];
		res.writeHead(body === undefined ? 404 : 200, { "content-type": "text/html; charset=utf-8" });
		res.end(body ?? "not found");
	});
	await new Promise<void>((r) => s.listen(0, "127.0.0.1", () => r()));
	const port = (s.address() as AddressInfo).port;
	return {
		url: `http://127.0.0.1:${port}`,
		hits,
		close: () => new Promise<void>((r) => s.close(() => r())),
	};
}

/** A WebSocket server standing in for the Desktop Bridge, once it listens. */
async function wsServer(host: string): Promise<{ port: number; connections: () => number; close: () => Promise<void> }> {
	const wss = new WebSocketServer({ port: 0, host });
	let n = 0;
	wss.on("connection", () => n++);
	await new Promise<void>((r) => wss.once("listening", () => r()));
	return {
		port: (wss.address() as AddressInfo).port,
		connections: () => n,
		close: () => new Promise<void>((r) => wss.close(() => r())),
	};
}

function profiles(): string[] {
	try {
		return readdirSync(os.tmpdir()).filter((n) => n.startsWith(PROFILE_PREFIX));
	} catch {
		return [];
	}
}

const request = (over: Record<string, unknown> = {}) =>
	({
		mode: "local",
		limits: LIMITS.local,
		fullPage: true,
		expandScrollContainers: false,
		maxHeight: 16000,
		colorScheme: "light",
		selectors: [],
		selectorAll: false,
		exclude: [],
		hideOverlays: true,
		settleMs: 100,
		actions: [] as ActionSpec[],
		javascript: true,
		freezeAnimations: true,
		rasterizeUnsupported: true,
		images: "embed",
		timeoutMs: 20_000,
		...over,
	}) as Any;

const VIEWPORT = { width: 1024, height: 900, name: "1024", deviceScaleFactor: 1, mobile: false };

suite("e2e: review fixes on real Chrome", () => {
	let skip = false;
	beforeAll(() => {
		skip = "error" in discoverBrowserCached();
	});
	beforeEach(() => resetPipelineStateForTests());
	afterAll(async () => {
		await closeAllLocalCaptures();
	}, 30_000);

	/** One Local session per test (popup and port guards are per browser). */
	async function open(ports: number[] = []) {
		const warnings = new WarningCollector();
		const session = await createLocalCaptureBackend({ env: {} }).open({
			signal: new AbortController().signal,
			mode: "local",
			policy: createUrlPolicy({ mode: "local" }),
			limits: LIMITS.local,
			protectedLocalPorts: ports,
			warnings,
		});
		return { session, warnings };
	}

	async function capture(
		session: CaptureSession,
		target: LoadTarget,
		over: Record<string, unknown> = {},
		warnings = new WarningCollector(),
	) {
		const cap = await captureViewport({
			session,
			request: request(over),
			viewport: VIEWPORT,
			target,
			backendKind: "local-chrome",
			signal: new AbortController().signal,
			warnings,
			allowStateChangingActions: true,
		});
		return { cap, warnings };
	}

	const page = (name: string): LoadTarget => ({
		kind: "html",
		html: readFileSync(path.join(PAGES, name), "utf8"),
		documentUrl: DEFAULT_DOCUMENT_URL,
	});
	const byId = (raw: RawCapture, id: string) => raw.nodes.find((n) => n.a?.id === id);

	// ---- the spec's named cases (§16 e2e-chrome) ----

	it("csp.html: the freeze sheet applies under style-src 'self' and the page's own styles load", async () => {
		if (skip) return;
		const { session } = await open();
		try {
			const { cap, warnings } = await capture(session, page("csp.html"));
			expect(cap.prepare.freezeSheet).toBe(true);
			expect(warnings.has("FREEZE_PARTIAL")).toBe(false);
			expect(cap.raw.canvas.bg).toBe("rgb(250, 250, 250)");
		} finally {
			await session.close();
		}
	}, 60_000);

	it("tojson.html: hostile main-world globals change nothing (isolated world)", async () => {
		if (skip) return;
		const { session } = await open();
		try {
			const hostile = page("tojson.html");
			const clean: LoadTarget = {
				kind: "html",
				html: (hostile as { html: string }).html.replace(/<script>[\s\S]*?<\/script>/, ""),
				documentUrl: DEFAULT_DOCUMENT_URL,
			};
			const a = (await capture(session, hostile)).cap.raw;
			const b = (await capture(session, clean)).cap.raw;
			const strip = (raw: RawCapture) => raw.nodes.map(({ sig: _s, ...n }) => n);
			expect(strip(a)).toEqual(strip(b));
			expect(a.styles).toEqual(b.styles);
			expect(byId(a, "box")?.r).toEqual([20, 20, 200, 100]);
		} finally {
			await session.close();
		}
	}, 60_000);

	it("app-shell.html: INNER_SCROLL_CONTAINER by default; full height with expandScrollContainers", async () => {
		if (skip) return;
		const { session } = await open();
		try {
			const def = await capture(session, page("app-shell.html"));
			expect(def.warnings.has("INNER_SCROLL_CONTAINER")).toBe(true);
			expect(def.cap.raw.doc.h).toBe(900);
			const full = await capture(session, page("app-shell.html"), { expandScrollContainers: true });
			expect(full.warnings.has("SCROLL_CONTAINER_EXPANDED")).toBe(true);
			expect(full.cap.raw.doc.h).toBeGreaterThanOrEqual(12 * 120);
		} finally {
			await session.close();
		}
	}, 60_000);

	it("transform-fixed.html: a fixed child of a transformed parent keeps its place after untransform", async () => {
		if (skip) return;
		const { session } = await open();
		try {
			const { cap } = await capture(session, page("transform-fixed.html"));
			// The parent's untransformed origin (100, 100) plus the child's own (5, 6).
			expect(byId(cap.raw, "child")?.r).toEqual([105, 106, 40, 30]);
		} finally {
			await session.close();
		}
	}, 60_000);

	it("structural.html: structural selectors keep the browser's offsets; nothing is inserted", async () => {
		if (skip) return;
		const { session } = await open();
		try {
			const { cap } = await capture(session, page("structural.html"));
			const list = byId(cap.raw, "list");
			const rows = cap.raw.nodes.filter((n) => n.p === list?.i && n.k === "el");
			expect(rows.map((n) => [n.r[0], n.r[1]])).toEqual([
				[20, 20],
				[20, 76],
				[20, 132],
			]);
			const card = cap.raw.nodes.find((n) => n.a?.cls === "card");
			const ps = cap.raw.nodes.filter((n) => n.p === card?.i);
			// The empty <p> is display:none and dropped; the first one has margin-top 0.
			expect(ps.map((n) => n.r[1])).toEqual([172, 212]);
			expect(cap.raw.nodes.some((n) => n.a?.id?.startsWith("fh-"))).toBe(false);
		} finally {
			await session.close();
		}
	}, 60_000);

	// ---- security ----

	it("no popup ever loads: the guard stops window.open and targeted links; with JavaScript off the backend closes them", async () => {
		if (skip) return;
		const bridge = await wsServer("127.0.0.1");
		const bp = bridge.port;
		const srv = await server({
			"/": `<a id="blank" target="_blank" href="/popup-target">open</a>
				<a id="named" target="foo" rel="opener" href="/popup-named">named</a>
				<button id="win" onclick="window.open('/popup-two')">win</button>
				<button id="frame" onclick="const f = document.createElement('iframe'); document.body.append(f); f.contentWindow.open('/popup-three')">frame</button>`,
			"/popup-target": `<iframe sandbox="allow-scripts" srcdoc="<script>new WebSocket('ws://127.0.0.1:${bp}/')</script>"></iframe>`,
			"/popup-named": "<p>named</p>",
			"/popup-two": "<p>two</p>",
			"/popup-three": "<p>three</p>",
		});
		try {
			// JavaScript on: nothing opens at all.
			{
				const { session } = await open([bp]);
				try {
					await capture(session, { kind: "url", url: `${srv.url}/` }, {
						actions: ["#blank", "#named", "#win", "#frame"].map((selector) => ({ type: "click", selector })),
					});
				} finally {
					await session.close();
				}
			}
			// JavaScript off (no guard script): a noopener popup is closed while still paused.
			{
				const { session, warnings } = await open([bp]);
				try {
					await capture(session, { kind: "url", url: `${srv.url}/` }, {
						javascript: false,
						actions: [{ type: "click", selector: "#blank" }],
					});
					expect(warnings.has("POPUP_BLOCKED")).toBe(true);
				} finally {
					await session.close();
				}
			}
			await sleep(300);
			expect(srv.hits.filter((h) => h.startsWith("/popup"))).toEqual([]);
			expect(bridge.connections()).toBe(0);
		} finally {
			await srv.close();
			await bridge.close();
		}
	}, 90_000);

	it("with JavaScript off, a popup that can script its opener doesn't block the capture (closed, scripts off)", async () => {
		if (skip) return;
		const bridge = await wsServer("127.0.0.1");
		const srv = await server({
			"/": `<a id="named" target="foo" href="/popup-named">named</a>`,
			"/popup-named": `<script>new WebSocket("ws://127.0.0.1:${bridge.port}/")</script>`,
		});
		const { session, warnings } = await open([bridge.port]);
		try {
			const t0 = Date.now();
			await capture(session, { kind: "url", url: `${srv.url}/` }, {
				javascript: false,
				actions: [{ type: "click", selector: "#named" }],
			});
			// Closing it while paused left the opener unresponsive until a 10 s timeout (measured).
			expect(Date.now() - t0).toBeLessThan(9_000);
			expect(warnings.has("POPUP_BLOCKED")).toBe(true);
			await sleep(500);
			expect(bridge.connections()).toBe(0);
		} finally {
			await session.close();
			await srv.close();
			await bridge.close();
		}
	}, 60_000);

	it("no download ever reaches the person's disk: <a download> (http and data:), an attachment response, a meta refresh with JavaScript off", async () => {
		if (skip) return;
		const tag = `fh-download-probe-${process.pid}-${Date.now()}`;
		const names = { link: `${tag}-link.bin`, att: `${tag}-att.bin`, meta: `${tag}-meta.bin`, data: `${tag}-data.bin` };
		const hits: string[] = [];
		const s2: Server = createServer((req, res) => {
			hits.push(req.url ?? "");
			const attach = (name: string) => {
				res.writeHead(200, { "content-type": "application/octet-stream", "content-disposition": `attachment; filename="${name}"` });
				res.end("probe");
			};
			if (req.url === "/file") return attach(names.link);
			if (req.url === "/att") return attach(names.att);
			if (req.url === "/meta-target") return attach(names.meta);
			res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
			if (req.url === "/meta") return res.end(`<meta http-equiv="refresh" content="0;url=/meta-target"><p>meta</p>`);
			res.end(`<p>dl</p><a id="l" href="/file" download="${names.link}">l</a><a id="a" href="/att">a</a>
				<script>document.getElementById("l").click(); setTimeout(function () { document.getElementById("a").click(); }, 50);</script>`);
		});
		await new Promise<void>((r) => s2.listen(0, "127.0.0.1", () => r()));
		const base = `http://127.0.0.1:${(s2.address() as AddressInfo).port}`;
		const downloads = path.join(os.homedir(), "Downloads");
		const landed = () => Object.values(names).filter((n) => existsSync(path.join(downloads, n)));
		const { session } = await open();
		try {
			const one = await capture(session, { kind: "url", url: `${base}/` }, { actions: [{ type: "wait", ms: 800 }] });
			expect(one.cap.raw.nodes.length).toBeGreaterThan(0);
			await capture(session, { kind: "url", url: `${base}/meta` }, { javascript: false, actions: [{ type: "wait", ms: 800 }] });
			await capture(session, {
				kind: "html",
				html: `<p>data</p><a id="d" href="data:application/octet-stream;base64,cHJvYmU=" download="${names.data}">d</a><script>document.getElementById("d").click()</script>`,
				documentUrl: DEFAULT_DOCUMENT_URL,
			}, { actions: [{ type: "wait", ms: 800 }] });
			// The page really asked for the downloads (so this checks the refusal, not a quiet page).
			expect(hits).toEqual(expect.arrayContaining(["/file", "/att", "/meta-target"]));
		} finally {
			await session.close();
			await new Promise<void>((r) => s2.close(() => r()));
		}
		await sleep(1000);
		const found = landed();
		for (const n of found) rmSync(path.join(downloads, n), { force: true });
		expect(found).toEqual([]);
	}, 90_000);

	it("speculation-rules prefetch and prerender requests never go out (profile 'Preload pages' off)", async () => {
		if (skip) return;
		const srv = await server({
			"/": `<p>spec</p><script type="speculationrules">{"prefetch":[{"source":"list","urls":["/xprefetch"]}],"prerender":[{"source":"list","urls":["/pre"]}]}</script>`,
			"/xprefetch": "<p>x</p>",
			"/pre": "<p>p</p>",
		});
		const { session } = await open();
		try {
			await capture(session, { kind: "url", url: `${srv.url}/` }, { actions: [{ type: "wait", ms: 1000 }] });
			await sleep(300);
			expect(srv.hits).not.toContain("/xprefetch");
			expect(srv.hits).not.toContain("/pre");
		} finally {
			await session.close();
			await srv.close();
		}
	}, 60_000);

	it("a socket to a protected port never connects, whatever the host name ([::], LOCALHOST., a sandboxed iframe)", async () => {
		if (skip) return;
		const bridge = await wsServer("::");
		const bp = bridge.port;
		const srv = await server({
			"/": `<p>hi</p><iframe sandbox="allow-scripts" srcdoc="<script>for (const h of ['[::]', 'LOCALHOST.', '127.0.0.1']) { try { new WebSocket('ws://' + h + ':${bp}/'); } catch (e) {} }</script>"></iframe>`,
		});
		const { session } = await open([bp]);
		try {
			await capture(session, { kind: "url", url: `${srv.url}/` }).catch((e: unknown) => {
				// The watcher may stop the capture instead; either way nothing may connect.
				expect((e as HtmlImportError).code).toBe("BRIDGE_ACCESS_BLOCKED");
			});
			await sleep(500);
			expect(bridge.connections()).toBe(0);
		} finally {
			await session.close();
			await srv.close();
			await bridge.close();
		}
	}, 60_000);

	it("typing never reaches a password field through a label, an earlier click or a focus handler", async () => {
		if (skip) return;
		const html = `<label for="pw" id="lbl">Password</label><input id="pw" type="password">
			<input id="fake" type="text"><input id="real" type="password" style="position:absolute;left:-999px">
			<script>document.getElementById("fake").addEventListener("focus", () => document.getElementById("real").focus());</script>
			<h1 id="h">Title</h1>`;
		const target: LoadTarget = { kind: "html", html, documentUrl: DEFAULT_DOCUMENT_URL };
		const { session } = await open();
		try {
			for (const actions of [
				[{ type: "type", selector: "#lbl", text: "hunter2" }],
				[{ type: "click", selector: "#pw" }, { type: "type", selector: "#h", text: "hunter2" }],
				[{ type: "type", selector: "#fake", text: "hunter2" }],
			] as ActionSpec[][]) {
				const err = await capture(session, target, { actions }).then(
					() => null,
					(e: unknown) => e as HtmlImportError,
				);
				expect(err?.code).toBe("ACTION_FAILED");
				const values = await session.evaluate<string[]>(
					`[document.getElementById("pw").value, document.getElementById("real").value]`,
					{ timeoutMs: 5000 },
				);
				expect(values).toEqual(["", ""]);
			}
		} finally {
			await session.close();
		}
	}, 90_000);

	// ---- through the tool (capture + mock Figma) ----

	function tool(protectedPorts: number[] = []) {
		const figma = new MockFigma({ fonts: [{ family: "Inter", style: "Regular" }], fileKey: "e2e" });
		const bridge = new FakeBridge([figma]);
		const tools = new Map<string, (a: unknown, c?: unknown) => Promise<Any>>();
		registerHtmlImportTools(
			{ registerTool: (n: string, _c: unknown, h: (a: unknown, c?: unknown) => Promise<Any>) => tools.set(n, h) } as never,
			async () => bridge.connector(),
			{
				getCaptureBackend: () => createLocalCaptureBackend({ env: {} }),
				protectedLocalPorts: () => protectedPorts,
				logger: { info: () => undefined, warn: () => undefined },
			},
		);
		const call = async (args: Record<string, unknown>, ctx?: unknown) => {
			const r = await (tools.get("figma_import_html") as (a: unknown, c?: unknown) => Promise<Any>)(args, ctx);
			return { data: JSON.parse(r.content[0].text), isError: r.isError === true };
		};
		return { call, figma };
	}

	it("html + a non-canonical baseUrl renders the provided HTML, never the live page at that URL", async () => {
		if (skip) return;
		const srv = await server({ "/": "<title>LIVE SERVER PAGE</title>", "/b/": "<title>LIVE B</title>" });
		const host = srv.url.replace("127.0.0.1", "LOCALHOST");
		try {
			for (const baseUrl of [srv.url, `${host}/`, `${srv.url}/a/../b/`]) {
				resetPipelineStateForTests();
				srv.hits.length = 0;
				const { call } = tool();
				const r = await call({ html: "<title>PROVIDED HTML</title><p>x</p>", baseUrl, dryRun: true });
				expect(r.isError).toBe(false);
				expect({ baseUrl, title: r.data.source.title }).toEqual({ baseUrl, title: "PROVIDED HTML" });
				expect(srv.hits.filter((h) => h === "/" || h === "/b/")).toEqual([]);
			}
		} finally {
			await srv.close();
		}
	}, 90_000);

	it("alert/confirm dialogs and a beforeunload page captured at two widths after a click don't hang", async () => {
		if (skip) return;
		const { call } = tool();
		const t0 = Date.now();
		const r1 = await call({ html: `<p>hello</p><script>alert("hi"); confirm("ok?");</script>`, dryRun: true, timeoutMs: 15000 });
		expect(r1.isError).toBe(false);
		expect(r1.data.warnings.map((w: Any) => w.code)).toContain("DIALOG_DISMISSED");
		resetPipelineStateForTests();
		const r2 = await call({
			html: `<button id="b">b</button><script>addEventListener("beforeunload", (e) => { e.preventDefault(); e.returnValue = ""; });</script>`,
			actions: [{ type: "click", selector: "#b" }],
			viewports: [{ width: 1024 }, { width: 390 }],
			dryRun: true,
			timeoutMs: 15000,
		});
		expect(r2.isError).toBe(false);
		expect(r2.data.frames).toHaveLength(2);
		// A hang would run into timeoutMs on every step; measured a few seconds, generous for load.
		expect(Date.now() - t0).toBeLessThan(45_000);
	}, 90_000);

	// ---- cleanup on every error and cancel path ----

	it("no Chrome, temporary profile or session is left after an error, a timeout, a cancel or an action failure", async () => {
		if (skip) return;
		const before = new Set(profiles());
		const srv = await server({ "/": "<p>ok</p>" });
		const check = () => {
			expect(liveChromeCountForTests()).toBe(0);
			expect(liveLocalSessionCountForTests()).toBe(0);
			expect(profiles().filter((p) => !before.has(p))).toEqual([]);
		};
		try {
			const cases: Array<[string, Record<string, unknown>, (() => AbortController) | null]> = [
				["navigation failure", { url: "http://127.0.0.1:9/" }, null],
				["action failure", { url: `${srv.url}/`, actions: [{ type: "click", selector: "#nope" }] }, null],
				["selector not found", { url: `${srv.url}/`, selectors: [".nope"] }, null],
				["timeout", { url: `${srv.url}/`, waitForSelector: "#never", timeoutMs: 5000 }, null],
				["cancel mid-capture", { url: `${srv.url}/`, settleMs: 5000 }, () => new AbortController()],
			];
			for (const [label, args, mkCtl] of cases) {
				resetPipelineStateForTests();
				const { call } = tool();
				const ctl = mkCtl?.();
				if (ctl) setTimeout(() => ctl.abort(), 1500);
				const r = await call({ ...args, dryRun: true }, ctl ? { mcpReq: { signal: ctl.signal } } : undefined);
				expect({ label, isError: r.isError }).toEqual({ label, isError: true });
				// close() runs in the pipeline's finally; give Chrome a moment to exit and the
				// profile removal its retries.
				for (let i = 0; i < 50 && (liveChromeCountForTests() > 0 || profiles().some((p) => !before.has(p))); i++) await sleep(100);
				check();
			}
			expect(existsSync(os.tmpdir())).toBe(true);
		} finally {
			await srv.close();
		}
	}, 180_000);
});
