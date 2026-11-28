/**
 * figma_preview_code_connect (spec §6.4): Figma-rendered Code Connect snippets
 * through the repo's CLI (`figma connect preview --output json`).
 *
 * The CLI renders a component from top-level property values it gets on the
 * command line (`--props TYPE:name=value`), and only sends the templates of the
 * files named. So for instances in a frame this is close to Dev Mode but not
 * exact: instance swaps, nested-instance overrides and slot contents can't be
 * passed, and values the CLI would split or trim (commas, line breaks, edge
 * spaces) are left at their defaults. Each result lists those approximations
 * instead of pretending to be exact.
 *
 * It runs the CLI with the token and sends template source to Figma, so it is
 * Local-only, behind the trust gate, and runs as a task when the client
 * supports one (several runs can take a while).
 */

import type { McpServer } from "@modelcontextprotocol/server";
import { runAsTaskIfSupported } from "../tasks.js";
import { type CliRunPlan, planCliRun } from "./cli-config.js";
import { type PreviewItem, parsePreviewOutput } from "./cli-output.js";
import { tailLog } from "./cli-scrub.js";
import { requireCliTrust } from "./cli-trust.js";
import { checkToken, type CliWorkspace, type CodeConnectCliToolDeps, guardedResult, openCliWorkspace } from "./cli-workspace.js";
import { assertRunFinished, cliFailed, isCliBusy, MAX_ARG_CHARS, probeFlags, requireFlags, runCli } from "./cli.js";
import { inferLanguageForLabel } from "./config.js";
import { CcError } from "./errors.js";
import { getMapCaptures } from "./figma-context.js";
import { LIMITS } from "./limits.js";
import { type Chosen, DocChooser, mainKey, resolveMains } from "./map.js";
import { fromRepoRelative } from "./paths.js";
import { renderTemplate } from "./render.js";
import { jsonBytes, okResult, throwIfAborted } from "./tool-env.js";
import type { Approximation, CapturedInstance, CodeConnectDoc } from "./types.js";

export interface PreviewArgs {
	repoRoot?: string;
	project?: string;
	configPath?: string;
	label?: string;
	mode: "instances" | "combinations";
	nodeId?: string;
	figmaUrl?: string;
	fileKey?: string;
	maxRuns?: number;
	budgetMs?: number;
	files?: string[];
	properties?: string[];
	maxCombinations?: number;
	unique?: boolean;
}

export interface PreviewResult {
	nodeId: string;
	instanceIds?: string[];
	file: string;
	props?: Record<string, string | boolean>;
	combinationLabel?: string;
	success: boolean;
	snippet?: string;
	language?: string;
	error?: string;
	approximations: Approximation[];
	unresolvedInstances?: Array<{ name?: string; guid?: string }>;
	renderedBy: "figma" | "local";
	/** Why a result was rendered locally instead of by Figma. */
	note?: string;
}

export interface PreviewReport {
	mode: "instances" | "combinations";
	cli: { version: string; path: string };
	results: PreviewResult[];
	skipped: Array<{ nodeIds: string[]; reason: string }>;
	budget: { runs: number; elapsedMs: number; exhausted: boolean };
	notes: string[];
	warnings: string[];
	log: string;
	logTruncated?: boolean;
	truncated?: boolean;
}

const APPROX_NOTE =
	"Figma renders these from top-level property values: instance swaps, nested-instance overrides and slot contents aren't sent by the CLI, so results that depend on them list approximations.";
const BUDGET_NOTE = "preview budget reached; rendered locally";
// biome-ignore lint/suspicious/noControlCharactersInRegex: control characters can't go on a command line
const CONTROL = /[\u0000-\u001f\u007f]/;
const LINE_BREAK = new RegExp(`[\\r\\n${String.fromCharCode(0x2028)}${String.fromCharCode(0x2029)}]`);

function clamp(v: number | undefined, def: number, min: number, max: number): number {
	return Math.min(max, Math.max(min, Math.round(v ?? def)));
}

function short(s: string, max = 120): string {
	return s.length > max ? `${s.slice(0, max - 1)}…` : s;
}

export async function handlePreview(
	deps: CodeConnectCliToolDeps,
	server: McpServer | undefined,
	args: PreviewArgs,
	ctx: unknown,
): Promise<unknown> {
	const ws = await openCliWorkspace(deps, args);
	const { cli } = ws;
	const notes: string[] = [];
	if (!cli.supportsTemplates) {
		throw new CcError("CC_CLI_TOO_OLD", `@figma/code-connect ${cli.version} can't preview template files. Upgrade @figma/code-connect (1.5 or later) in the repo.`);
	}
	if (args.mode === "combinations") {
		if (!args.files?.length) {
			throw new CcError("CC_INPUT_INVALID", 'mode: "combinations" needs files: the Code Connect files (repo-relative) whose components to render.');
		}
		if (args.nodeId || args.figmaUrl) notes.push("nodeId and figmaUrl are only used in instances mode; they were ignored.");
	} else {
		if (args.files?.length) notes.push("files is only used in combinations mode; it was ignored.");
		if (args.properties?.length) notes.push("properties is only used in combinations mode; it was ignored.");
	}
	for (const p of args.properties ?? []) {
		if (!p.trim() || p.startsWith("-") || CONTROL.test(p) || p !== p.trim()) {
			throw new CcError("CC_INPUT_INVALID", `Property name "${short(p, 60)}" can't be passed to the CLI (empty, leading "-", edge spaces or control characters).`);
		}
	}
	const label = args.label;
	const plan = planCliRun(ws.cfg, ws.index, cli, "preview", args.mode === "combinations" ? args.files : undefined, {
		root: ws.root,
		...(label ? { label } : {}),
	});
	notes.push(...plan.notes);
	const report: PreviewReport = {
		mode: args.mode,
		cli: { version: cli.version, path: cli.packageRel },
		results: [],
		skipped: [],
		budget: { runs: 0, elapsedMs: 0, exhausted: false },
		notes,
		warnings: [...plan.warnings],
		log: "",
	};
	if (plan.files.length === 0) {
		notes.push("No Code Connect template files matched in this project, so there is nothing to preview.");
		return okResult(report);
	}

	const token = checkToken(deps);
	if (!token.ok) throw token.error;
	const gate = requireCliTrust(server, ctx, cli, {
		withToken: true,
		op: "It sends template source and property values to Figma (api.figma.com) for rendering.",
		repo: ws.repoLabel,
	});
	if (!gate.proceed) return gate.result;

	const runCtx = { projectDirAbs: ws.projectAbs, root: ws.root };
	const flags = await probeFlags(ws.cliPorts, cli, "preview", runCtx);
	requireFlags(flags, ["--output", args.mode === "instances" ? "--props" : "--all"], "preview", cli);
	let unique = args.unique !== false;
	if (args.mode === "combinations") {
		if (unique && !flags.has("--unique")) {
			unique = false;
			notes.push("This CLI has no --unique option (1.5.3+), so every combination was rendered (--all).");
		}
		if (args.maxCombinations !== undefined) requireFlags(flags, ["--max-combinations"], "preview", cli);
		else if (!flags.has("--max-combinations")) notes.push("This CLI has no --max-combinations option, so its own cap applied.");
	}
	if (isCliBusy(ws.projectAbs)) {
		throw new CcError("CC_BUSY", "Another Code Connect CLI run is already in progress for this project.", "Wait for it to finish, then try again.");
	}
	const t = token.token;
	return runAsTaskIfSupported(
		ctx,
		(signal) =>
			guardedResult("preview", () =>
				args.mode === "instances"
					? previewInstances(deps, ws, plan, args, t, report, signal)
					: previewCombinations(ws, plan, args, t, { unique, maxCombinations: flags.has("--max-combinations") }, report, signal),
			),
		{ statusMessage: "Rendering Code Connect previews…" },
	);
}

// ---------------------------------------------------------------------------
// Combinations
// ---------------------------------------------------------------------------

async function previewCombinations(
	ws: CliWorkspace,
	plan: CliRunPlan,
	args: PreviewArgs,
	token: string,
	opts: { unique: boolean; maxCombinations: boolean },
	report: PreviewReport,
	signal: AbortSignal,
): Promise<PreviewReport> {
	const started = Date.now();
	const n = clamp(args.maxCombinations, LIMITS.previewDefaultCombinations, 1, LIMITS.previewMaxCombinations);
	const run = await runCli(
		ws.cliPorts,
		ws.cli,
		{
			sub: "preview",
			positional: plan.files.map((f) => fromRepoRelative(ws.root, f)),
			flags: ["--output", "json", ...(opts.maxCombinations ? ["--max-combinations", String(n)] : [])],
			// Property names last: --all/--unique are variadic.
			variadic: [opts.unique ? "--unique" : "--all", ...(args.properties ?? [])],
		},
		{ plan, projectDirAbs: ws.projectAbs, root: ws.root, token, timeoutMs: LIMITS.cliPreviewTimeoutMs, signal },
	);
	assertRunFinished(run, "`figma connect preview`", LIMITS.cliPreviewTimeoutMs);
	const items = parsePreviewOutput(run, { root: ws.root, projectRel: ws.projectRel });
	if (!items) throw cliFailed("`figma connect preview`", run);
	report.results = items.map((it) => fromItem(it, { nodeId: it.nodeId, file: it.filePath }, []));
	report.budget = { runs: 1, elapsedMs: Date.now() - started, exhausted: false };
	const log = tailLog(run.stderr);
	report.log = log.log;
	if (log.logTruncated) report.logTruncated = true;
	return trimPreview(report);
}

function unresolvedApprox(it: PreviewItem): Approximation[] {
	const u = it.unresolvedInstances ?? [];
	if (!u.length) return [];
	const names = u
		.map((x) => x.name || x.guid || "")
		.filter(Boolean)
		.slice(0, 5)
		.map((x) => short(x, 60));
	return [
		{
			kind: "unconnected-nested",
			note: `${u.length} nested instance${u.length === 1 ? " has" : "s have"} no Code Connect${names.length ? `: ${names.join(", ")}` : ""}.`,
		},
	];
}

function fromItem(it: PreviewItem, base: Pick<PreviewResult, "nodeId" | "file"> & Partial<PreviewResult>, approx: Approximation[]): PreviewResult {
	const labels = it.propertyCombinationLabels?.length ? it.propertyCombinationLabels : it.propertyCombinationLabel ? [it.propertyCombinationLabel] : [];
	return {
		...base,
		...(labels.length ? { combinationLabel: short(labels.join(" | "), 500) } : {}),
		success: it.success,
		...(it.snippet !== undefined ? { snippet: it.snippet } : {}),
		...(it.language ? { language: it.language } : {}),
		...(it.error ? { error: it.error } : {}),
		approximations: [...approx, ...unresolvedApprox(it)],
		...(it.unresolvedInstances?.length ? { unresolvedInstances: it.unresolvedInstances } : {}),
		renderedBy: "figma",
	};
}

// ---------------------------------------------------------------------------
// Instances
// ---------------------------------------------------------------------------

/**
 * The `--props` pairs for one instance, and what can't be passed. The CLI
 * splits every --props argument on "," and trims names and values, so such
 * values would arrive changed; they're left out (Figma uses the default) and
 * reported.
 */
export function previewPairs(c: Pick<CapturedInstance, "props" | "nested" | "slots">): {
	pairs: string[];
	props: Record<string, string | boolean>;
	approximations: Approximation[];
} {
	const pairs: string[] = [];
	const props: Record<string, string | boolean> = {};
	const approximations: Approximation[] = [];
	const swaps: string[] = [];
	for (const name of Object.keys(c.props).sort()) {
		const { type, value } = c.props[name];
		if (type === "INSTANCE_SWAP") {
			swaps.push(name);
			continue;
		}
		if (type !== "VARIANT" && type !== "BOOLEAN" && type !== "TEXT") continue;
		props[name] = value;
		const v = type === "BOOLEAN" ? (value === true ? "true" : "false") : String(value);
		let why: string | null = null;
		if (name.includes(",") || name.includes("=")) why = "its name has a comma or =";
		else if (!name.trim() || name !== name.trim()) why = "its name has leading or trailing spaces";
		else if (CONTROL.test(name)) why = "its name has control characters";
		else if (type !== "BOOLEAN" && v.includes(",")) why = "the value has a comma";
		else if (type !== "BOOLEAN" && LINE_BREAK.test(v)) why = "the value has a line break";
		else if (type !== "BOOLEAN" && v !== v.trim()) why = "the value has leading or trailing spaces";
		else if (CONTROL.test(v)) why = "the value has control characters";
		// The wrapper refuses any argv value over MAX_ARG_CHARS; one long TEXT
		// value must not abort the whole run (captured values reach 4096 chars).
		else if (`${type}:${name}=${v}`.length > MAX_ARG_CHARS) why = "the value is too long to pass on the command line";
		if (why) {
			approximations.push({
				kind: "preview-default-used",
				note: `${type} "${short(name, 80)}": ${why}, which the CLI can't pass on, so Figma used the component's default.`,
			});
			continue;
		}
		pairs.push(`${type}:${name}=${v}`);
	}
	if (swaps.length) {
		approximations.push({
			kind: "preview-default-used",
			note: `Instance swaps (${swaps.slice(0, 5).map((s) => short(s, 60)).join(", ")}) can't be passed to the CLI, so Figma used the defaults.`,
		});
	}
	if (c.nested.length || c.slots.some((s) => s.children.length)) {
		approximations.push({
			kind: "nested-content",
			note: "Nested instances and slot contents aren't sent by the CLI: Figma rendered the component from its top-level property values.",
		});
	}
	return { pairs, props, approximations };
}

interface Tuple {
	doc: CodeConnectDoc;
	nodeId: string;
	captures: CapturedInstance[];
	pairs: string[];
	props: Record<string, string | boolean>;
	approximations: Approximation[];
}

async function previewInstances(
	deps: CodeConnectCliToolDeps,
	ws: CliWorkspace,
	plan: CliRunPlan,
	args: PreviewArgs,
	token: string,
	report: PreviewReport,
	signal: AbortSignal,
): Promise<PreviewReport> {
	const started = Date.now();
	const captures = await getMapCaptures(deps, {
		...(args.nodeId ? { nodeIds: [args.nodeId] } : {}),
		...(args.fileKey ? { fileKey: args.fileKey } : {}),
		...(args.figmaUrl ? { figmaUrl: args.figmaUrl } : {}),
		maxInstances: LIMITS.mapDefaultInstances,
		includeNested: false,
		signal,
	});
	report.notes.push(...captures.notes);
	if (captures.truncated) report.notes.push(`Only the first ${captures.instances.length} instances were read.`);
	throwIfAborted(signal);
	const locations = await resolveMains(deps, captures.instances, captures.fileKey, ws.index.docs, signal);
	const preferred = args.label ?? ws.cfg.effective.label ?? undefined;
	const chooser = new DocChooser(ws.index.byNode, preferred, args.label !== undefined);
	const docFor = (main: CapturedInstance["main"], capture?: CapturedInstance, label?: string): Chosen | null => {
		if (!main) return null;
		const loc = locations.get(mainKey(main));
		if (!loc || "unresolved" in loc) return null;
		const key = `${loc.fileKey}:${loc.nodeId}`;
		return label === undefined ? chooser.choose(key, capture) : chooser.chooseIn(key, label, capture);
	};

	const planned = new Set(plan.files);
	const skipped = new Map<string, string[]>();
	const skip = (id: string, reason: string) => skipped.set(reason, [...(skipped.get(reason) ?? []), id]);
	const tuples = new Map<string, Tuple>();
	for (const c of captures.instances) {
		if (!c.main) {
			skip(c.id, "No main component (it may have been deleted).");
			continue;
		}
		const loc = locations.get(mainKey(c.main));
		if (!loc || "unresolved" in loc) {
			skip(c.id, loc && "unresolved" in loc ? loc.unresolved : "Its library component couldn't be located.");
			continue;
		}
		const chosen = docFor(c.main, c);
		if (!chosen) {
			skip(c.id, "No Code Connect for this component in the repo; don't invent a component for it.");
			continue;
		}
		if (!planned.has(chosen.doc.file)) {
			skip(c.id, `${chosen.doc.file} isn't a file this CLI can preview (for example a figma.connect file on CLI 2.x).`);
			continue;
		}
		const { pairs, props, approximations } = previewPairs(c);
		// Same component, same top-level values → one render.
		const key = JSON.stringify([chosen.doc.file, loc.nodeId, Object.entries(props)]);
		const existing = tuples.get(key);
		if (existing) existing.captures.push(c);
		else tuples.set(key, { doc: chosen.doc, nodeId: loc.nodeId, captures: [c], pairs, props, approximations });
	}
	report.skipped = [...skipped.entries()].map(([reason, ids]) => ({ nodeIds: ids.slice(0, 20), reason }));
	if (tuples.size) report.notes.push(APPROX_NOTE);

	const maxRuns = clamp(args.maxRuns, LIMITS.previewDefaultRuns, 1, LIMITS.previewMaxRuns);
	const budgetMs = clamp(args.budgetMs, LIMITS.previewDefaultBudgetMs, 10_000, LIMITS.previewMaxBudgetMs);
	let runs = 0;
	let exhausted = false;
	const logs: string[] = [];
	for (const t of tuples.values()) {
		throwIfAborted(signal);
		const base = {
			nodeId: t.nodeId,
			instanceIds: t.captures.map((c) => c.id).slice(0, 50),
			file: t.doc.file,
			props: t.props,
		};
		const elapsed = Date.now() - started;
		if (!exhausted && (runs >= maxRuns || elapsed >= budgetMs)) exhausted = true;
		if (exhausted) {
			report.results.push({ ...localRender(ws, t, base, docFor), note: BUDGET_NOTE });
			continue;
		}
		const timeoutMs = Math.min(LIMITS.cliPreviewTimeoutMs, Math.max(5_000, budgetMs - elapsed));
		// One file per run: the CLI parses and sends only that template.
		const runPlan = planCliRun(ws.cfg, ws.index, ws.cli, "preview", [t.doc.file], { root: ws.root, ...(args.label ? { label: args.label } : {}) });
		let run: Awaited<ReturnType<typeof runCli>>;
		try {
			run = await runCli(
				ws.cliPorts,
				ws.cli,
				{
					sub: "preview",
					positional: [fromRepoRelative(ws.root, t.doc.file)],
					flags: ["--output", "json"],
					variadic: t.pairs.length ? ["--props", ...t.pairs] : [],
				},
				{ plan: runPlan, projectDirAbs: ws.projectAbs, root: ws.root, token, timeoutMs, signal },
			);
		} catch (e) {
			// An argument this tuple can't pass fails this result only; the runs
			// already made (each one sent data to Figma) are kept.
			if (!(e instanceof CcError) || e.code !== "CC_INPUT_INVALID") throw e;
			report.results.push({ ...base, success: false, error: e.message, approximations: t.approximations, renderedBy: "figma" });
			continue;
		}
		runs++;
		logs.push(run.stderr);
		if (run.cancelled || run.overflow || run.spawnError) assertRunFinished(run, "`figma connect preview`");
		if (run.timedOut) {
			exhausted = true;
			report.results.push({
				...base,
				success: false,
				error: `The CLI didn't finish within ${Math.round(timeoutMs / 1000)} s; the remaining instances were rendered locally.`,
				approximations: t.approximations,
				renderedBy: "figma",
			});
			continue;
		}
		const items = parsePreviewOutput(run, { root: ws.root, projectRel: ws.projectRel });
		const mine = items?.filter((i) => i.nodeId === t.nodeId) ?? [];
		if (!items || !mine.length) {
			const tail = run.stderr.trim().split("\n").slice(-4).join(" ").slice(-400);
			report.results.push({
				...base,
				success: false,
				error: items ? "The CLI returned no snippet for this component." : `The CLI failed (exit ${run.exitCode ?? "?"})${tail ? `: ${tail}` : "."}`,
				approximations: t.approximations,
				renderedBy: "figma",
			});
			continue;
		}
		for (const it of mine) report.results.push(fromItem(it, base, t.approximations));
	}
	if (exhausted) report.notes.push(`${BUDGET_NOTE} (maxRuns ${maxRuns}, budgetMs ${budgetMs}).`);
	report.budget = { runs, elapsedMs: Date.now() - started, exhausted };
	const log = tailLog(logs.join("\n"));
	report.log = log.log;
	if (log.logTruncated) report.logTruncated = true;
	return trimPreview(report);
}

function localRender(
	ws: CliWorkspace,
	t: Tuple,
	base: Pick<PreviewResult, "nodeId" | "file" | "instanceIds" | "props">,
	docFor: (main: CapturedInstance["main"], capture?: CapturedInstance, label?: string) => Chosen | null,
): PreviewResult {
	if (t.doc.format !== "template" && t.doc.format !== "batch") {
		return { ...base, success: false, error: `${t.doc.format} files can't be rendered locally.`, approximations: t.approximations, renderedBy: "local" };
	}
	const language = ws.cfg.effective.language ?? inferLanguageForLabel(t.doc.label);
	// Nested lookups stay within this doc's label, as in Dev Mode.
	const r = renderTemplate(t.doc, t.captures[0], { resolveDoc: (main) => docFor(main, undefined, t.doc.label)?.doc ?? null, language, expandSlots: false });
	return {
		...base,
		success: r.status === "rendered",
		...(r.code !== undefined ? { snippet: r.code } : {}),
		language,
		...(r.status !== "rendered" ? { error: `Not rendered locally (${r.status}).` } : {}),
		approximations: r.approximations,
		renderedBy: "local",
	};
}

/** Past 100 KB: the log, then snippets beyond the first 50. */
function trimPreview(r: PreviewReport): PreviewReport {
	if (jsonBytes(r) <= LIMITS.responseIdealBytes) return r;
	r.log = "";
	r.logTruncated = true;
	r.truncated = true;
	if (jsonBytes(r) <= LIMITS.responseIdealBytes) return r;
	for (const x of r.results.slice(50)) delete x.snippet;
	if (jsonBytes(r) <= LIMITS.responseHardBytes) return r;
	r.results = r.results.slice(0, 50);
	return r;
}
