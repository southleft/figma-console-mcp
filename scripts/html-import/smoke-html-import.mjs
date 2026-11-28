#!/usr/bin/env node
/**
 * Real-Chrome smoke run for figma_import_html, without Figma (html.md §16 "Smoke script").
 *
 * Drives the Local backend (your installed Chrome/Edge/Brave/Chromium) through the whole capture →
 * plan half of the pipeline: capture, normalize, layout inference, images (bytes read from the
 * browser and transcoded in the utility page; the "upload" is a stub that hands out fake hashes),
 * then the build plan and its chunks. Prints JSON stats and writes, per width, raw-<w>.json,
 * spec-<w>.json and screenshot-<w>.png. Exits non-zero if the capture failed or a Chrome process
 * from the run is still alive.
 *
 * Needs a build first (npm run build:local); --dist points at another build output.
 *
 *   node scripts/html-import/smoke-html-import.mjs --fixture [kitchen-sink.html]
 *   node scripts/html-import/smoke-html-import.mjs --url http://localhost:5055/ --width 1440,390 --dark --out /tmp/smoke
 */

import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import * as path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, "..", "..");

function parseArgs(argv) {
	const o = {
		widths: [1440],
		dark: false,
		out: path.join(process.cwd(), "html-import-smoke"),
		dist: path.join(REPO, "dist"),
	};
	for (let i = 0; i < argv.length; i++) {
		const a = argv[i];
		const next = () => {
			const v = argv[++i];
			if (v === undefined) throw new Error(`${a} needs a value`);
			return v;
		};
		if (a === "--url") o.url = next();
		else if (a === "--fixture")
			o.fixture =
				argv[i + 1] && !argv[i + 1].startsWith("--")
					? next()
					: "kitchen-sink.html";
		else if (a === "--width")
			o.widths = next()
				.split(",")
				.map((w) => Number(w.trim()))
				.filter((w) => w > 0);
		else if (a === "--dark") o.dark = true;
		else if (a === "--out") o.out = path.resolve(next());
		else if (a === "--dist") o.dist = path.resolve(next());
		else if (a === "--help" || a === "-h") o.help = true;
		else throw new Error(`Unknown argument ${a}`);
	}
	if (!o.help && !o.url && !o.fixture) o.fixture = "kitchen-sink.html";
	return o;
}

async function load(dist, rel) {
	const file = path.join(dist, "core", "html-import", rel);
	try {
		return await import(pathToFileURL(file).href);
	} catch (err) {
		throw new Error(
			`Couldn't load ${path.relative(REPO, file)} (${err.message}). Run npm run build:local first, or pass --dist.`,
		);
	}
}

/** Origin only: the smoke output never repeats a URL's path or query. */
function originOf(url) {
	try {
		const u = new URL(url);
		return u.protocol === "file:" ? "file://" : `${u.protocol}//${u.host}`;
	} catch {
		return "invalid-url";
	}
}

async function main() {
	const o = parseArgs(process.argv.slice(2));
	if (o.help) {
		console.log(
			readFileSync(fileURLToPath(import.meta.url), "utf8")
				.split("\n")
				.slice(2, 16)
				.join("\n"),
		);
		return 0;
	}
	const [
		schema,
		warningsMod,
		urlPolicy,
		localBackend,
		chrome,
		capture,
		frameSpec,
		images,
		plan,
		report,
	] = await Promise.all([
		load(o.dist, "schema.js"),
		load(o.dist, "warnings.js"),
		load(o.dist, "url-policy.js"),
		load(o.dist, "local/local-backend.js"),
		load(o.dist, "local/chrome-process.js"),
		load(o.dist, "capture-viewport.js"),
		load(o.dist, "frame-spec.js"),
		load(o.dist, "images.js"),
		load(o.dist, "plan.js"),
		load(o.dist, "report.js"),
	]);
	const warnings = new warningsMod.WarningCollector();
	const args = {
		viewports: o.widths.map((width) => ({ width })),
		colorScheme: o.dark ? "dark" : "light",
		dryRun: true,
	};
	if (o.url) args.url = o.url;
	else
		args.html = readFileSync(
			path.join(
				REPO,
				"tests",
				"fixtures",
				"html-import",
				"pages",
				path.basename(o.fixture),
			),
			"utf8",
		);
	const req = schema.validateImportArgs(args, { mode: "local", warnings });
	const backend = localBackend.createLocalCaptureBackend({ env: process.env });
	const policy = urlPolicy.createUrlPolicy({
		mode: "local",
		...(backend.checkFile ? { checkFile: backend.checkFile } : {}),
	});
	let target;
	if (req.target.kind === "html")
		target = {
			kind: "html",
			html: req.target.html,
			documentUrl: req.target.documentUrl,
		};
	else {
		const checked = await policy.checkTarget(req.target.url);
		target =
			checked.kind === "file"
				? { kind: "file", url: checked.url }
				: { kind: "url", url: checked.url };
	}
	mkdirSync(o.out, { recursive: true });
	const controller = new AbortController();
	const t0 = Date.now();
	const session = await backend.open({
		signal: controller.signal,
		mode: "local",
		policy,
		limits: req.limits,
		protectedLocalPorts: [],
		warnings,
	});
	const launchMs = Date.now() - t0;
	let uploaded = 0;
	let uploadedBytes = 0;
	const pipeline = new images.ImagePipeline({
		limits: req.limits,
		warnings,
		dryRun: false,
		mode: req.images,
		upload: async (items) => {
			const hashes = {};
			for (const it of items) {
				uploaded++;
				uploadedBytes += Math.floor((it.b64.length * 3) / 4);
				hashes[it.id] = `smoke-${it.id}`;
			}
			return { hashes, failed: [] };
		},
	});
	const frames = [];
	const perViewport = [];
	let frameIndex = 0;
	try {
		for (const vp of req.viewports) {
			const tv = Date.now();
			const cap = await capture.captureViewport({
				session,
				request: req,
				viewport: vp,
				target,
				backendKind: backend.kind,
				signal: controller.signal,
				warnings,
			});
			writeFileSync(
				path.join(o.out, `raw-${vp.width}.json`),
				JSON.stringify(cap.raw),
			);
			const res = frameSpec.buildFrameSpecs(
				cap.raw,
				{
					options: {
						maxHeight: req.maxHeight,
						fullPage: req.fullPage,
						images: req.images,
						rasterizeUnsupported: req.rasterizeUnsupported,
						rasterMaxCount: req.limits.rasterMaxCount,
					},
					warnings,
					viewport: vp,
					frameIndex,
					snapshot: cap.snapshot,
					hints: null,
				},
				{
					autoLayout: req.autoLayout,
					simplify: req.simplify,
					maxLayers: req.maxLayers,
					rasterMaxCount: req.limits.rasterMaxCount,
				},
			);
			const tImages = Date.now();
			await pipeline.processViewport({
				session,
				frames: res.frames,
				imageRequests: res.imageRequests,
				rasterRequests: res.rasterRequests,
				svgImageRequests: res.svgImageRequests,
				deviceScaleFactor: vp.deviceScaleFactor,
				signal: controller.signal,
			});
			const imagesMs = Date.now() - tImages;
			const shotH = Math.min(res.frames[0]?.root.box.h ?? vp.height, 16000);
			// Chrome multiplies the clip scale by the device pixel ratio; 1/dpr gives CSS pixels.
			const shot = await session.screenshot(
				{ x: 0, y: 0, width: vp.width, height: shotH },
				1 / vp.deviceScaleFactor,
			);
			writeFileSync(path.join(o.out, `screenshot-${vp.width}.png`), shot);
			writeFileSync(
				path.join(o.out, `spec-${vp.width}.json`),
				JSON.stringify(res.frames, null, 1),
			);
			frames.push(...res.frames);
			frameIndex += Math.max(1, res.frames.length);
			perViewport.push({
				width: vp.width,
				ms: Date.now() - tv,
				imagesMs,
				capture: cap.timings,
				rawChars: cap.rawChars,
				loadStatus: cap.load.status,
			});
		}
	} finally {
		await session.close();
	}
	const fontPlan = plan.planFontsForFrames(frames, [], {
		fontMap: req.fontMap,
		fontFallback: req.fontFallback,
	});
	const requestedFamilies = [
		...new Set(fontPlan.substitutions.map((s) => s.requested)),
	].slice(0, 20);
	const built = plan.planBuild(frames, {
		req,
		probe: null,
		importId: "smoke0000000",
		images: pipeline.resolver(),
		fontPlan,
		sourceName: "smoke",
		warnings,
	});
	await localBackend.closeAllLocalCaptures();
	const liveChrome = chrome.liveChromeCountForTests();
	const stats = {
		source:
			target.kind === "html"
				? `html (${o.fixture ?? "inline"})`
				: originOf(target.url),
		browser: session.browserVersion,
		launchMs,
		totalMs: Date.now() - t0,
		viewports: perViewport,
		frames: frames.map((f) => report.frameResult(f)),
		images: { uploaded, uploadedBytes },
		fontsRequested: requestedFamilies,
		plan: {
			ops: built.chunks.reduce((n, c) => n + c.ops.length, 0),
			chunks: built.chunks.length,
			maxChunkBytes: Math.max(0, ...built.chunks.map((c) => c.bytes)),
			finalize: built.finalize.length,
		},
		warnings: warnings.list(),
		out: o.out,
		liveChrome,
	};
	console.log(JSON.stringify(stats, null, 2));
	return liveChrome === 0 ? 0 : 2;
}

main().then(
	(code) => process.exit(code),
	(err) => {
		console.error(
			`smoke-html-import failed: ${err?.code ? `${err.code}: ` : ""}${err?.message ? err.message : err}`,
		);
		process.exit(1);
	},
);
