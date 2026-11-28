/**
 * figma_unpublish_code_connect (spec §6.6): remove published Code Connect,
 * either for every doc in the project's Code Connect files (files mode) or for
 * one node and label (node mode).
 *
 * CLI hazard H6: `unpublish --node X --label Y --dry-run` really deletes (the
 * CLI's dry-run exit is only in the files branch). So `--dry-run` is never
 * passed with `--node`: node-mode dry runs are ours and spawn nothing. The
 * files-mode dry run does use the CLI's own `--dry-run` (it exits after
 * listing the files and before reading the token), cross-checked against our
 * file list, with targets from the static index.
 */

import type { McpServer } from "@modelcontextprotocol/server";
import { confirmStep, notConfirmedResult } from "../confirm.js";
import { runAsTaskIfSupported } from "../tasks.js";
import { type CliRunPlan, planCliRun } from "./cli-config.js";
import { nodeKeyOf, parseUnpublishDryRun, parseUnpublishOutput } from "./cli-output.js";
import { cliSentence, dialogList, dialogText, dialogValue, requireCliTrust, trustCli } from "./cli-trust.js";
import {
	checkToken,
	type CliWorkspace,
	type CodeConnectCliToolDeps,
	configReport,
	filesUnchanged,
	guardedResult,
	openCliWorkspace,
	planFileStats,
} from "./cli-workspace.js";
import { assertRunFinished, cliFailed, isCliBusy, probeFlags, requireFlags, runCli, runLog } from "./cli.js";
import { CcError } from "./errors.js";
import { getLintContexts } from "./figma-context.js";
import { parseFigmaNodeUrl } from "./figma-url.js";
import { LIMITS } from "./limits.js";
import { argsMismatch, computePlanId, getPlan, type PlanSummary, registerPlan } from "./plan.js";
import { okResult } from "./tool-env.js";

export interface UnpublishArgs {
	repoRoot?: string;
	project?: string;
	configPath?: string;
	mode: "files" | "node";
	files?: string[];
	figmaUrl?: string;
	label?: string;
	dryRun?: boolean;
	planId?: string;
}

interface Target {
	url: string;
	label: string;
	component?: string;
}

export interface UnpublishReport {
	dryRun: boolean;
	planId?: string;
	mode: "files" | "node";
	cli: { version: string; path: string };
	targets: Target[];
	count: number;
	config?: ReturnType<typeof configReport>;
	skipped?: CliRunPlan["skipped"];
	unpublish?: {
		ok: boolean;
		deleted: Array<{ url: string; label: string }>;
		failed: Array<{ url: string; label: string; reason: string }>;
		noneFound: boolean;
	};
	warnings: string[];
	notes: string[];
	exitCode: number | null;
	log: string;
	logTruncated?: boolean;
	next: string;
}

// Each of these would be read as something else by the CLI (or a shell, if a
// person copies the command); URLs from tool arguments are passed as given
// only when they contain none of them.
// biome-ignore lint/suspicious/noControlCharactersInRegex: rejecting control characters is the point
const UNSAFE_URL_CHARS = /[\s\u0000-\u001f\u007f]/;

function plural(n: number, word: string): string {
	return `${n} ${word}${n === 1 ? "" : "s"}`;
}

function targetKey(t: Target): string {
	return `${nodeKeyOf(t.url)}\0${t.label}`;
}

export async function handleUnpublish(
	deps: CodeConnectCliToolDeps,
	server: McpServer | undefined,
	args: UnpublishArgs,
	ctx: unknown,
): Promise<unknown> {
	const ws = await openCliWorkspace(deps, args);
	return args.mode === "node" ? nodeMode(deps, server, ws, args, ctx) : filesMode(deps, server, ws, args, ctx);
}

// ---------------------------------------------------------------------------
// Files mode
// ---------------------------------------------------------------------------

async function filesMode(
	deps: CodeConnectCliToolDeps,
	server: McpServer | undefined,
	ws: CliWorkspace,
	args: UnpublishArgs,
	ctx: unknown,
): Promise<unknown> {
	const dryRun = args.dryRun !== false;
	const { cli } = ws;
	// Legacy react/html figma.connect files are allowed here: the CLI's
	// unpublish parses them in-process ("exempt" mode), no native build.
	const plan = planCliRun(ws.cfg, ws.index, cli, "unpublish-files", args.files, { root: ws.root, ...(args.label ? { label: args.label } : {}) });
	const warnings = [...plan.warnings];
	const notes = [...plan.notes];
	if (args.figmaUrl) notes.push("figmaUrl is only used in node mode; it was ignored.");
	const labelArgs = args.label ? ["--label", args.label] : [];
	const base = {
		mode: "files" as const,
		cli: { version: cli.version, path: cli.packageRel },
		config: configReport(ws, plan),
		skipped: plan.skipped,
	};
	if (plan.files.length === 0) {
		const empty: UnpublishReport = {
			...base,
			dryRun,
			targets: [],
			count: 0,
			warnings,
			notes: [...notes, "No Code Connect files matched in this project, so there is nothing to unpublish."],
			exitCode: null,
			log: "",
			next: "Check codeConnect.include in figma.config.json and the files argument.",
		};
		return okResult(empty);
	}

	// The CLI's label rule: --label, else the config label, else the doc's own.
	const configLabel = typeof plan.sanitized.codeConnect.label === "string" ? plan.sanitized.codeConnect.label : undefined;
	const planned = new Set(plan.files);
	const seen = new Set<string>();
	const targets: Target[] = [];
	let noUrl = 0;
	for (const d of ws.index.docs) {
		if (!planned.has(d.file)) continue;
		if (!d.url) {
			noUrl++;
			continue;
		}
		const t: Target = { url: d.url, label: args.label ?? configLabel ?? d.label, ...(d.component ? { component: d.component } : {}) };
		const k = targetKey(t);
		if (seen.has(k)) continue;
		seen.add(k);
		targets.push(t);
	}
	targets.sort((a, b) => (targetKey(a) < targetKey(b) ? -1 : 1));
	if (noUrl) notes.push(`${plural(noUrl, "doc")} without a // url= line can't be unpublished and ${noUrl === 1 ? "was" : "were"} left out.`);
	const planId = computePlanId("unpublish", {
		mode: "files",
		project: ws.projectRel,
		sanitizedHash: plan.sanitizedHash,
		cliId: cli.cliId,
		label: args.label ?? null,
		files: plan.files,
		targets: targets.map((t) => [t.url, t.label]),
	});
	const labels = [...new Set(targets.map((t) => t.label))].sort();
	const runCtx = { projectDirAbs: ws.projectAbs, root: ws.root };
	const stats = planFileStats(ws.index, plan);
	const bound = {
		repoRoot: ws.root,
		project: ws.projectRel,
		configPath: ws.cfg.path,
		files: args.files?.length ? [...new Set(args.files)].sort() : null,
		label: args.label ?? null,
	};

	if (dryRun) {
		const gate = requireCliTrust(server, ctx, cli, {
			withToken: false,
			op: "It lists the Code Connect files it would unpublish (without your token).",
			repo: ws.repoLabel,
		});
		if (!gate.proceed) return gate.result;
		requireFlags(await probeFlags(ws.cliPorts, cli, "unpublish", runCtx), ["--dry-run", ...(args.label ? ["--label"] : [])], "unpublish", cli);
		const run = await runCli(
			ws.cliPorts,
			cli,
			{ sub: "unpublish", flags: ["--dry-run", ...labelArgs] },
			{ plan, ...runCtx, timeoutMs: LIMITS.cliUnpublishTimeoutMs },
		);
		assertRunFinished(run, "`figma connect unpublish --dry-run`", LIMITS.cliUnpublishTimeoutMs);
		if (run.exitCode !== 0) throw cliFailed("`figma connect unpublish --dry-run`", run);
		const listed = parseUnpublishDryRun(run, ws.root);
		const extra = listed.files.filter((f) => !planned.has(f));
		const missing = plan.files.filter((f) => !listed.files.includes(f));
		if (extra.length || missing.length) {
			const why = listed.unreadable.length ? ` The CLI couldn't read ${listed.unreadable.map((u) => u.file).slice(0, 3).join(", ")}.` : "";
			throw new CcError(
				"CC_CLI_FAILED",
				`The CLI would unpublish a different set of files than planned (${[
					extra.length ? `extra: ${extra.slice(0, 5).join(", ")}` : "",
					missing.length ? `missing: ${missing.slice(0, 5).join(", ")}` : "",
				]
					.filter(Boolean)
					.join("; ")}).${why}`,
				"Nothing was unpublished. Fix the files the CLI can't read, then run the dry run again.",
			);
		}
		registerPlan(planId, { kind: "unpublish", mode: "files", project: ws.projectRel, count: targets.length, labels, args: bound });
		const token = checkToken(deps);
		if (!token.ok) notes.push(`The real unpublish needs FIGMA_ACCESS_TOKEN: ${token.error.message}`);
		const log = runLog(run);
		const report: UnpublishReport = {
			...base,
			dryRun: true,
			planId,
			targets,
			count: targets.length,
			warnings,
			notes,
			exitCode: run.exitCode,
			log: log.log,
			...(log.logTruncated ? { logTruncated: true } : {}),
			next: `Dry run only; nothing was removed. To remove Code Connect for these ${plural(targets.length, "component")}, call figma_unpublish_code_connect again with the same arguments as this dry run (mode: "files" and the same files and label), plus dryRun: false and planId: "${planId}" (the person is asked to confirm).`,
		};
		return okResult(report);
	}

	const token = checkToken(deps);
	if (!token.ok) throw token.error;
	const known = checkPlan(args.planId, "files");
	const mismatch = argsMismatch(known, bound, "the figma_unpublish_code_connect tool");
	if (mismatch) throw mismatch;
	if (planId !== args.planId) {
		throw new CcError("CC_PLAN_MISMATCH", "The Code Connect files or the CLI changed since the dry run. Run the dry run again and review it.");
	}
	if (isCliBusy(ws.projectAbs)) {
		throw new CcError("CC_BUSY", "Another Code Connect CLI run is already in progress for this project.", "Wait for it to finish, then try again.");
	}
	const message = `Remove Code Connect for ${plural(targets.length, "component")} (label: ${labels.length ? dialogList(labels) : "from the files"}) from Figma? ${cliSentence(cli, true, ws.repoLabel)} Developers will stop seeing these snippets in Dev Mode for everyone who uses the library. You can publish them again from these files.`;
	const confirmed = askConfirm(server, ctx, planId, message);
	if (!confirmed.proceed) return confirmed.result;
	// The confirm carried the CLI trust text (with the token), so accepting it trusts the CLI for that too.
	if (confirmed.accepted) trustCli(cli.cliId, true);

	const t = token.token;
	return runAsTaskIfSupported(
		ctx,
		(signal) =>
			guardedResult("unpublish", async () => {
				if (!(await filesUnchanged(ws.fs, ws.root, stats))) {
					throw new CcError("CC_PLAN_MISMATCH", "A Code Connect file changed while unpublishing was being confirmed. Run the dry run again and review it.");
				}
				requireFlags(await probeFlags(ws.cliPorts, cli, "unpublish", { ...runCtx, signal }), args.label ? ["--label"] : [], "unpublish", cli);
				const run = await runCli(
					ws.cliPorts,
					cli,
					{ sub: "unpublish", flags: labelArgs },
					{ plan, ...runCtx, token: t, timeoutMs: LIMITS.cliUnpublishTimeoutMs, signal },
				);
				return finishRun(run, { ...base, dryRun: false, planId, targets, count: targets.length, warnings, notes });
			}),
		{ statusMessage: "Unpublishing Code Connect…" },
	);
}

// ---------------------------------------------------------------------------
// Node mode
// ---------------------------------------------------------------------------

async function nodeMode(
	deps: CodeConnectCliToolDeps,
	server: McpServer | undefined,
	ws: CliWorkspace,
	args: UnpublishArgs,
	ctx: unknown,
): Promise<unknown> {
	const dryRun = args.dryRun !== false;
	const { cli } = ws;
	const warnings: string[] = [];
	const notes: string[] = [];
	if (args.files?.length) notes.push("files is only used in files mode; it was ignored.");
	if (!args.figmaUrl) throw new CcError("CC_INPUT_INVALID", 'mode: "node" needs figmaUrl: the Figma URL of the component (with node-id).');
	if (!args.label) throw new CcError("CC_INPUT_INVALID", 'mode: "node" needs label: the Code Connect label to remove (e.g. React).');
	const url = args.figmaUrl.trim();
	if (UNSAFE_URL_CHARS.test(url)) throw new CcError("CC_INPUT_INVALID", "figmaUrl contains whitespace or control characters.");
	const parsed = parseFigmaNodeUrl(url);
	if (!parsed.ok) throw new CcError("CC_INPUT_INVALID", parsed.error);
	if (!parsed.value.fileKey) throw new CcError("CC_INPUT_INVALID", "figmaUrl has no file key (expected …/design/<fileKey>/…?node-id=…).");
	if (parsed.value.hostWarning) warnings.push(parsed.value.hostWarning.message);
	if (parsed.value.branchKey) notes.push("This is a branch URL; Code Connect is published on the main file, so the main file key is what counts.");
	const fileKey = parsed.value.fileKey;
	const nodeId = parsed.value.nodeId;

	let component: string | undefined;
	try {
		const lc = await getLintContexts(deps, fileKey, [nodeId], { wantPublishStatus: false });
		const c = lc.contexts.get(`${fileKey}:${nodeId}`);
		if (c && "name" in c) component = c.name;
		else if (c && "missing" in c) warnings.push(`Node ${nodeId} wasn't found in that Figma file; there may be nothing to remove.`);
	} catch {
		notes.push("The node couldn't be read from Figma (no Desktop Bridge on that file and no token), so its name isn't shown.");
	}
	const target: Target = { url, label: args.label, ...(component ? { component } : {}) };
	const planId = computePlanId("unpublish", { mode: "node", project: ws.projectRel, url, label: args.label, cliId: cli.cliId });
	const bound = { repoRoot: ws.root, project: ws.projectRel, figmaUrl: url, label: args.label };
	const base = {
		mode: "node" as const,
		cli: { version: cli.version, path: cli.packageRel },
		targets: [target],
		count: 1,
	};

	if (dryRun) {
		// Nothing is spawned: the CLI's --dry-run doesn't apply to --node (H6).
		registerPlan(planId, { kind: "unpublish", mode: "node", project: ws.projectRel, count: 1, labels: [args.label], args: bound });
		const token = checkToken(deps);
		if (!token.ok) notes.push(`The real unpublish needs FIGMA_ACCESS_TOKEN: ${token.error.message}`);
		const report: UnpublishReport = {
			...base,
			dryRun: true,
			planId,
			warnings,
			notes: [
				...notes,
				"Node mode removes whatever is published for this node and label, which may have come from another repo or from Figma's UI.",
			],
			exitCode: null,
			log: "",
			next: `Dry run only; nothing was removed and the CLI wasn't run. To remove it, call figma_unpublish_code_connect again with mode: "node", the same figmaUrl and label, dryRun: false and planId: "${planId}" (the person is asked to confirm).`,
		};
		return okResult(report);
	}

	const token = checkToken(deps);
	if (!token.ok) throw token.error;
	const known = checkPlan(args.planId, "node");
	const mismatch = argsMismatch(known, bound, "the figma_unpublish_code_connect tool");
	if (mismatch) throw mismatch;
	if (planId !== args.planId) {
		throw new CcError("CC_PLAN_MISMATCH", "figmaUrl, label or the CLI changed since the dry run. Run the dry run again and review it.");
	}
	if (isCliBusy(ws.projectAbs)) {
		throw new CcError("CC_BUSY", "Another Code Connect CLI run is already in progress for this project.", "Wait for it to finish, then try again.");
	}
	// The component name comes from the Figma file; the URL and label from the call.
	const shownUrl = dialogText(url, 200, { middle: true });
	const what = component ? `${dialogValue(component, 80)} (${shownUrl})` : shownUrl;
	const message = `Remove the published Code Connect for ${what} (label: ${dialogValue(args.label)}) from Figma? ${cliSentence(cli, true, ws.repoLabel)} Developers will stop seeing it in Dev Mode for everyone who uses the library. This removes whatever is published for that node and label, which may have come from another repo or from Figma's UI; restoring it means publishing it again from wherever it came from.`;
	const confirmed = askConfirm(server, ctx, planId, message);
	if (!confirmed.proceed) return confirmed.result;
	// The confirm carried the CLI trust text (with the token), so accepting it trusts the CLI for that too.
	if (confirmed.accepted) trustCli(cli.cliId, true);

	// The CLI loads project info before its --node branch; an empty include
	// matches nothing and the in-process html parser can't start a native build.
	const nodePlan = { sanitized: { codeConnect: { include: [], exclude: ["node_modules/**"], parser: "html", label: args.label } } };
	const label = args.label;
	const runCtx = { projectDirAbs: ws.projectAbs, root: ws.root };
	const t = token.token;
	return runAsTaskIfSupported(
		ctx,
		(signal) =>
			guardedResult("unpublish", async () => {
				requireFlags(await probeFlags(ws.cliPorts, cli, "unpublish", { ...runCtx, signal }), ["--node", "--label"], "unpublish", cli);
				const run = await runCli(
					ws.cliPorts,
					cli,
					// Never --dry-run here: with --node the CLI would delete anyway.
					{ sub: "unpublish", flags: ["--node", url, "--label", label] },
					{ plan: nodePlan, ...runCtx, token: t, timeoutMs: LIMITS.cliUnpublishTimeoutMs, signal },
				);
				return finishRun(run, { ...base, dryRun: false, planId, warnings, notes });
			}),
		{ statusMessage: "Unpublishing Code Connect…" },
	);
}

// ---------------------------------------------------------------------------
// Shared
// ---------------------------------------------------------------------------

function checkPlan(planId: string | undefined, mode: "files" | "node"): PlanSummary {
	if (!planId) throw new CcError("CC_PLAN_REQUIRED", "A real unpublish needs the planId of a dry run made in this session.");
	const known = getPlan(planId);
	if (!known || known.kind !== "unpublish" || known.mode !== mode) {
		throw new CcError(
			"CC_PLAN_UNKNOWN",
			`This planId wasn't issued by an unpublish dry run in ${mode} mode in this server session, or it expired (plans last 30 minutes).`,
		);
	}
	return known;
}

type Confirmed = { proceed: true; accepted: boolean } | { proceed: false; result: unknown };

/** Proceed when the person accepted (or the client can't ask: the host's prompt is the gate). */
function askConfirm(server: McpServer | undefined, ctx: unknown, planId: string, message: string): Confirmed {
	const step = confirmStep(server, ctx as Parameters<typeof confirmStep>[1], `confirm_unpublish_code_connect_${planId}`, {
		message,
		fields: { confirm: { type: "boolean", title: "Remove from Figma", default: false } },
		required: ["confirm"],
	});
	if (step.status === "ask") return { proceed: false, result: step.result };
	if (step.status === "declined" || step.status === "cancelled") {
		return { proceed: false, result: notConfirmedResult("unpublishing Code Connect", step) };
	}
	if (step.status === "accepted" && step.content.confirm !== true) {
		return { proceed: false, result: notConfirmedResult("unpublishing Code Connect", { status: "declined" }) };
	}
	return { proceed: true, accepted: step.status === "accepted" };
}

function finishRun(
	run: Awaited<ReturnType<typeof runCli>>,
	report: Omit<UnpublishReport, "unpublish" | "exitCode" | "log" | "next">,
): UnpublishReport {
	if (run.cancelled || run.overflow || run.spawnError) assertRunFinished(run, "`figma connect unpublish`");
	const out = parseUnpublishOutput(run);
	const deletedKeys = new Set(out.deleted.map((d) => `${nodeKeyOf(d.url)}\0${d.label}`));
	const allDeleted = report.targets.every((t) => deletedKeys.has(targetKey(t)));
	const ok = run.exitCode === 0 && !run.timedOut && out.failed.length === 0 && out.deleted.length > 0 && allDeleted;
	const warnings = [...report.warnings];
	if (run.timedOut) warnings.push(`The CLI didn't finish within ${LIMITS.cliUnpublishTimeoutMs / 1000} s and was stopped; some mappings may have been removed.`);
	if (out.httpStatus === 403) warnings.push("Figma refused the request (403): the token needs Code Connect: Write and File content: Read.");
	if (out.noneFound) warnings.push("Figma found nothing published for these components and label.");
	const log = runLog(run);
	return {
		...report,
		unpublish: { ok, deleted: out.deleted, failed: out.failed, noneFound: out.noneFound },
		warnings,
		exitCode: run.exitCode,
		log: log.log,
		...(log.logTruncated ? { logTruncated: true } : {}),
		next: ok
			? "Removed. Dev Mode no longer shows these snippets for this label."
			: `Not everything was removed (see unpublish.failed${out.requestError ? `; the CLI said: ${out.requestError}` : ""}).`,
	};
}
