#!/usr/bin/env node
/**
 * Regenerate tests/fixtures/codeconnect/cli-logs/<version>/ from a REAL
 * @figma/code-connect CLI, run against a scripted local mock of the Figma API.
 *
 *   CC_CLI_PATH=/path/to/node_modules/@figma/code-connect node scripts/codeconnect/capture-cli-fixtures.mjs
 *
 * Why: the publish/unpublish/preview output parsers in
 * src/core/codeconnect/cli-output.ts scrape the CLI's human-readable logs. The
 * tests run those parsers against what a real CLI printed, so a CLI release
 * that rewords its output fails a test instead of silently reporting "ok".
 *
 * Safety:
 *  - The CLI is pointed at http://127.0.0.1:<port>/v1 with --api-url and runs
 *    with --skip-update-check, DO_NOT_TRACK=1 and no proxy, so nothing leaves
 *    this machine. The mock never forwards anything.
 *  - The token is a dummy. It is never written to the fixtures (the script
 *    fails if it would be).
 *  - The project is a throwaway temp folder; this repo is never the CLI's cwd
 *    or --dir. The temp path is replaced by "<repo>" in the stored output,
 *    which is what the server's scrubber produces.
 *  - This script never downloads the CLI: point CC_CLI_PATH at one you
 *    installed yourself.
 */

import { spawn } from "node:child_process";
import * as fs from "node:fs";
import * as http from "node:http";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, "..", "..");

const cliPathArg = process.env.CC_CLI_PATH;
if (!cliPathArg) {
	console.error("Set CC_CLI_PATH to an installed @figma/code-connect package folder (or its dist/cli.js).");
	process.exit(2);
}
const cliJs = cliPathArg.endsWith(".js") ? path.resolve(cliPathArg) : path.join(path.resolve(cliPathArg), "dist", "cli.js");
const pkgJson = JSON.parse(fs.readFileSync(path.join(path.dirname(path.dirname(cliJs)), "package.json"), "utf8"));
if (pkgJson.name !== "@figma/code-connect") {
	console.error(`${cliJs} isn't @figma/code-connect.`);
	process.exit(2);
}
const version = String(pkgJson.version);
const outDir = process.env.CC_FIXTURE_OUT ?? path.join(repoRoot, "tests", "fixtures", "codeconnect", "cli-logs", version);

const FILE_KEY = "AbCdEfGhIjKlMnOpQrStUv";
const DUMMY_TOKEN = `figd_${"Dummy0Capture0Token0".repeat(2)}`;
const url = (node) => `https://www.figma.com/design/${FILE_KEY}/Acme-UI?node-id=${node}`;

const TEMPLATES = {
	"src/Button.figma.ts": `// url=${url("1-2")}
// source=https://github.com/acme/ui/blob/main/src/Button.tsx
// component=Button
import figma from 'figma'
const instance = figma.selectedInstance
const size = instance.getEnum('Size', { Small: 'sm', Large: 'lg' })
const disabled = instance.getBoolean('Disabled')
export default {
  example: figma.code\`<Button\${figma.helpers.react.renderProp('size', size)}\${figma.helpers.react.renderProp('disabled', disabled)} />\`,
  imports: ['import { Button } from "@acme/ui"'],
  id: 'button',
}
`,
	"src/Card.figma.ts": `// url=${url("1-3")}
// source=https://github.com/acme/ui/blob/main/src/Card.tsx
// component=Card
import figma from 'figma'
export default {
  example: figma.code\`<Card />\`,
  imports: ['import { Card } from "@acme/ui"'],
  id: 'card',
}
`,
};
const BROKEN = {
	"src/Broken.figma.ts": `// url=${url("1-4")}
// component=Broken
import figma from 'figma'
import _ from 'lodash'
export default { example: figma.code\`<Broken />\` }
`,
};

function defs() {
	return {
		Size: { type: "VARIANT", defaultValue: "Small", variantOptions: ["Small", "Large"] },
		Disabled: { type: "BOOLEAN", defaultValue: false },
	};
}

function nodesResponse(ids, frameIds = new Set()) {
	const nodes = {};
	for (const id of ids) {
		nodes[id] = {
			document: {
				id,
				name: id === "1:2" ? "Button" : id === "1:3" ? "Card" : "Node",
				type: frameIds.has(id) ? "FRAME" : "COMPONENT_SET",
				componentPropertyDefinitions: frameIds.has(id) ? undefined : defs(),
				children: [],
			},
			components: {},
		};
	}
	return { name: "Acme UI", nodes };
}

const both = [
	{ figmaNode: url("1-2"), label: "React" },
	{ figmaNode: url("1-3"), label: "React" },
];

/** Each scenario: CLI args (after `connect`), files, and how the mock answers. */
const SCENARIOS = [
	{ name: "parse-ok", args: ["parse"], outFile: true },
	{ name: "parse-unreadable", args: ["parse"], outFile: true, extraFiles: BROKEN },
	{ name: "publish-success", args: ["publish"], upload: () => [200, { meta: { published_nodes: both, failed_nodes: [] } }] },
	{
		name: "publish-partial-failure",
		args: ["publish"],
		upload: () => [200, { meta: { published_nodes: [both[0]], failed_nodes: [{ ...both[1], reason: "Internal error while saving the mapping" }] } }],
	},
	{
		name: "publish-ui-conflict",
		args: ["publish"],
		upload: () => [200, { meta: { published_nodes: [both[0]], failed_nodes: [{ ...both[1], reason: "Code Connect UI mapping already exists" }] } }],
	},
	{ name: "publish-unreported", args: ["publish"], upload: () => [200, { meta: { published_nodes: [both[0]], failed_nodes: [] } }] },
	{
		name: "publish-pro-active-selection",
		args: ["publish"],
		upload: () => [
			200,
			{ meta: { published_nodes: both, failed_nodes: [], new_active_selections: [{ file_key: FILE_KEY, library_name: "Acme UI", framework: "React" }] } },
		],
	},
	{
		name: "publish-pro-restricted",
		args: ["publish"],
		upload: () => [
			200,
			{
				meta: {
					published_nodes: [],
					failed_nodes: both.map((n) => ({
						...n,
						reason: "Cannot publish Code Connect mappings to this library because another library is active for this Professional plan.",
						errors: [{ code: "CODE_CONNECT_PRO_LIBRARY_INACTIVE" }],
					})),
				},
			},
		],
	},
	{ name: "publish-403", args: ["publish"], upload: () => [403, { status: 403, err: "Invalid token", message: "Invalid token" }] },
	{ name: "publish-validation-failed", args: ["publish"], frames: new Set(["1:3"]), upload: () => [500, { message: "should not be reached" }] },
	{ name: "unpublish-dry-run", args: ["unpublish", "--dry-run"] },
	{
		name: "unpublish-success",
		args: ["unpublish"],
		remove: () => [200, { meta: { deleted_count: 2, deleted_nodes: both, failed_count: 0, failed_nodes: [] } }],
	},
	{
		name: "unpublish-partial-failure",
		args: ["unpublish"],
		remove: () => [
			200,
			{ meta: { deleted_count: 1, deleted_nodes: [both[0]], failed_count: 1, failed_nodes: [{ ...both[1], reason: "insufficient permissions" }] } },
		],
	},
	{ name: "unpublish-none", args: ["unpublish"], remove: () => [200, { meta: { deleted_count: 0, deleted_nodes: [], failed_count: 0, failed_nodes: [] } }] },
	{
		name: "unpublish-node",
		args: ["unpublish", "--node", url("1-2"), "--label", "React"],
		remove: () => [200, { meta: { deleted_count: 1, deleted_nodes: [both[0]], failed_count: 0, failed_nodes: [] } }],
	},
	{
		name: "preview-json",
		args: ["preview", "@FILE:src/Button.figma.ts", "--output", "json", "--props", "VARIANT:Size=Large", "BOOLEAN:Disabled=true"],
		preview: () => [
			200,
			{
				meta: {
					results: [
						{
							nodeId: "1:2",
							snippet: '<Button size="lg" disabled />',
							language: "tsx",
							component: "Button",
							propertyCombinationLabel: "Size=Large, Disabled=true",
						},
					],
				},
			},
		],
	},
	{
		name: "preview-unique",
		args: ["preview", "@FILE:src/Button.figma.ts", "--output", "json", "--max-combinations", "10", "--unique", "Size"],
		preview: () => [
			200,
			{
				meta: {
					results: [
						{ nodeId: "1:2", snippet: '<Button size="sm" />', language: "tsx", component: "Button", propertyCombinationLabel: "Size=Small" },
						{ nodeId: "1:2", snippet: '<Button size="lg" />', language: "tsx", component: "Button", propertyCombinationLabel: "Size=Large" },
					],
				},
			},
		],
	},
];

function startMock(scenario) {
	const server = http.createServer((req, res) => {
		const chunks = [];
		req.on("data", (c) => chunks.push(c));
		req.on("end", () => {
			const u = new URL(req.url ?? "/", "http://127.0.0.1");
			const send = ([status, body]) => {
				res.writeHead(status, { "content-type": "application/json" });
				res.end(JSON.stringify(body));
			};
			const nodes = u.pathname.match(/^\/v1\/files\/([A-Za-z0-9]+)\/nodes$/);
			if (req.method === "GET" && nodes) {
				const ids = (u.searchParams.get("ids") ?? "").split(",").filter(Boolean);
				return send([200, nodesResponse(ids, scenario.frames)]);
			}
			if (u.pathname === "/v1/code_connect" && req.method === "POST" && scenario.upload) return send(scenario.upload());
			if (u.pathname === "/v1/code_connect" && req.method === "DELETE" && scenario.remove) return send(scenario.remove());
			if (u.pathname === "/v1/code_connect/preview_snippets" && req.method === "POST" && scenario.preview) return send(scenario.preview());
			send([404, { message: `mock has no route for ${req.method} ${u.pathname}` }]);
		});
	});
	return new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve(server)));
}

function writeProject(dir, files) {
	for (const [rel, content] of Object.entries(files)) {
		const abs = path.join(dir, ...rel.split("/"));
		fs.mkdirSync(path.dirname(abs), { recursive: true });
		fs.writeFileSync(abs, content);
	}
}

async function capture(scenario) {
	const proj = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "cc-capture-")));
	const home = fs.mkdtempSync(path.join(os.tmpdir(), "cc-capture-home-"));
	const files = { ...TEMPLATES, ...(scenario.extraFiles ?? {}) };
	writeProject(proj, files);
	const include = Object.keys(files).sort();
	const configPath = path.join(proj, "figma.config.json");
	fs.writeFileSync(configPath, JSON.stringify({ codeConnect: { include, exclude: ["node_modules/**"], parser: "html", label: "React" } }, null, 2));
	const server = await startMock(scenario);
	const port = server.address().port;
	const outFile = path.join(proj, "out.json");
	const args = scenario.args.map((a) => (a.startsWith("@FILE:") ? path.join(proj, a.slice(6)) : a));
	const argv = [
		cliJs,
		"connect",
		...args,
		"--dir",
		proj,
		"--config",
		configPath,
		...(scenario.outFile ? ["--outFile", outFile] : []),
		"--api-url",
		`http://127.0.0.1:${port}/v1`,
		"--skip-update-check",
	];
	// The mock runs in this process, so the CLI must run asynchronously (a
	// synchronous spawn would block the mock from answering).
	const result = await new Promise((resolve) => {
		const child = spawn(process.execPath, argv, {
			cwd: home,
			env: {
				PATH: process.env.PATH ?? "",
				HOME: home,
				FIGMA_ACCESS_TOKEN: DUMMY_TOKEN,
				DO_NOT_TRACK: "1",
				FORCE_COLOR: "0",
				NO_COLOR: "1",
				NODE_ENV: "production",
				CI: "1",
			},
			stdio: ["ignore", "pipe", "pipe"],
		});
		let stdout = "";
		let stderr = "";
		child.stdout.on("data", (d) => {
			stdout += d;
		});
		child.stderr.on("data", (d) => {
			stderr += d;
		});
		const timer = setTimeout(() => child.kill("SIGKILL"), 60_000);
		child.on("close", (code) => {
			clearTimeout(timer);
			resolve({ code, stdout, stderr });
		});
	});
	server.close();
	const outText = scenario.outFile && fs.existsSync(outFile) ? fs.readFileSync(outFile, "utf8") : undefined;
	// Stable fixtures: no temp paths, no random mock port.
	const clean = (s) =>
		s === undefined
			? undefined
			: s
					.split(proj)
					.join("<repo>")
					.split(home)
					.join("<home>")
					.replace(/127\.0\.0\.1:\d+/g, "127.0.0.1:<port>");
	const record = {
		scenario: scenario.name,
		cliVersion: version,
		args: scenario.args.map((a) => (a.startsWith("@FILE:") ? `<repo>/${a.slice(6)}` : a)),
		files: include,
		exitCode: result.code,
		stdout: clean(result.stdout),
		stderr: clean(result.stderr),
		...(outText !== undefined ? { outFile: clean(outText) } : {}),
	};
	const text = `${JSON.stringify(record, null, 2)}\n`;
	if (text.includes(DUMMY_TOKEN)) throw new Error(`${scenario.name}: the dummy token appeared in the CLI output; refusing to write it.`);
	fs.mkdirSync(outDir, { recursive: true });
	fs.writeFileSync(path.join(outDir, `${scenario.name}.json`), text);
	fs.rmSync(proj, { recursive: true, force: true });
	fs.rmSync(home, { recursive: true, force: true });
	return record;
}

for (const s of SCENARIOS) {
	const r = await capture(s);
	console.log(`${s.name}: exit ${r.exitCode}`);
}
console.log(`Wrote ${SCENARIOS.length} fixtures to ${path.relative(repoRoot, outDir)}`);
