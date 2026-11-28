/**
 * figma_publish_code_connect (spec §6.5): publish the repo's Code Connect
 * files with the repo's own CLI, dry run first.
 *
 * Dry run: the CLI parses exactly what would be published (no token), the docs
 * are linted against the live components, and a planId binds the result. Real
 * run: called with the same arguments plus the planId; the planId is checked,
 * then the person confirms, then, right before publishing, the files are
 * parsed again without any cache (the CLI also bundles relative helpers and
 * reads batch templates, which no stat check covers) and the planId must still
 * match; only then does the CLI publish, with the token in its env only. The
 * handler re-runs from the top after the elicitation, so nothing before the
 * confirm writes anything (the parse writes only into its own temp folder).
 *
 * The CLI exits 0 on per-node failures and is silent about docs the server
 * ignored, so `ok` requires every parsed doc to be listed as published.
 */

import type { McpServer } from "@modelcontextprotocol/server";
import { confirmStep, notConfirmedResult } from "../confirm.js";
import { runAsTaskIfSupported } from "../tasks.js";
import { type CliRunPlan, planCliRun } from "./cli-config.js";
import { type CliDoc, type ParsedPublish, parseParseOutput, parsePublishOutput, type UnreadableFile } from "./cli-output.js";
import { cliSentence, dialogList, dialogText, dialogValue, requireCliTrust, trustCli } from "./cli-trust.js";
import {
	checkToken,
	type CliWorkspace,
	type CodeConnectCliToolDeps,
	configReport,
	filesUnchanged,
	guardedResult,
	type LintOutcome,
	type LintReport,
	lintPlanned,
	openCliWorkspace,
	planFileStats,
} from "./cli-workspace.js";
import { assertRunFinished, hasProbedFlags, isCliBusy, probeFlags, requireFlags, runCli, runLog } from "./cli.js";
import { CcError } from "./errors.js";
import { parseFigmaNodeUrl } from "./figma-url.js";
import { LIMITS } from "./limits.js";
import {
	type CachedParse,
	canonicalDocs,
	computePlanId,
	argsMismatch,
	getCachedParse,
	getPlan,
	type PlanSummary,
	parseCacheKey,
	registerPlan,
	setCachedParse,
} from "./plan.js";
import { fromRepoRelative } from "./paths.js";
import { jsonBytes, okResult } from "./tool-env.js";
import type { LintIssue } from "./types.js";

export interface PublishArgs {
	repoRoot?: string;
	project?: string;
	configPath?: string;
	files?: string[];
	label?: string;
	dryRun?: boolean;
	planId?: string;
	force?: boolean;
	batchSize?: number;
	allowUnreadableFiles?: boolean;
	lint?: boolean;
	ignoreLintErrors?: boolean;
	fileKey?: string;
}

interface DocOut {
	component?: string;
	url: string;
	label: string;
	file: string;
}

export interface PublishReport {
	dryRun: boolean;
	planId?: string;
	cli: { version: string; path: string };
	docs: DocOut[];
	count: number;
	config: ReturnType<typeof configReport>;
	skipped: CliRunPlan["skipped"];
	unreadable: UnreadableFile[];
	lint: LintReport;
	publish?: {
		ok: boolean;
		activeSelection?: ParsedPublish["activeSelection"];
		proPlanRestricted?: boolean;
		published: ParsedPublish["published"];
		failed: ParsedPublish["failed"];
		uiConflicts: ParsedPublish["uiConflicts"];
		unreported: ParsedPublish["unreported"];
		validationFailures: ParsedPublish["validationFailures"];
	};
	warnings: string[];
	notes: string[];
	exitCode: number | null;
	timedOut?: boolean;
	log: string;
	logTruncated?: boolean;
	truncated?: boolean;
	next: string;
}

const NO_FILES_NOTE =
	"No Code Connect template files matched in this project: check codeConnect.include in figma.config.json (e.g. [\"src/**/*.figma.ts\"]) and the files argument.";

function docsOut(docs: readonly CliDoc[]): DocOut[] {
	return docs.map((d) => ({
		...(typeof d.component === "string" && d.component ? { component: d.component } : {}),
		url: d.figmaNode,
		label: d.label,
		file: d._codeConnectFilePath ?? "",
	}));
}

function libraryText(docs: readonly CliDoc[], names: Map<string, string>): string {
	const keys = [...new Set(docs.map((d) => parseFigmaNodeUrl(d.figmaNode)).flatMap((r) => (r.ok && r.value.fileKey ? [r.value.fileKey] : [])))];
	if (keys.length === 0) return "Figma";
	// File names come from Figma and keys from the repo's URLs: both go through the dialog sanitizer.
	const shown = keys.slice(0, 3).map((k) => {
		const name = names.get(k);
		const key = dialogText(k, 40);
		return name ? `${dialogValue(name, 80)} (${key})` : key;
	});
	return `${keys.length === 1 ? "the library" : "the libraries"} ${shown.join(", ")}${keys.length > 3 ? ` and ${keys.length - 3} more` : ""}`;
}

function plural(n: number, word: string): string {
	return `${n} ${word}${n === 1 ? "" : "s"}`;
}

/** The arguments the planId binds, as a real run must repeat them (spec §5.7). */
function boundArgs(ws: CliWorkspace, args: PublishArgs): Record<string, unknown> {
	return {
		repoRoot: ws.root,
		project: ws.projectRel,
		configPath: ws.cfg.path,
		files: args.files?.length ? [...new Set(args.files)].sort() : null,
		label: args.label ?? null,
		force: args.force === true,
		batchSize: args.batchSize ?? null,
		allowUnreadableFiles: args.allowUnreadableFiles === true,
	};
}

export async function handlePublish(
	deps: CodeConnectCliToolDeps,
	server: McpServer | undefined,
	args: PublishArgs,
	ctx: unknown,
): Promise<unknown> {
	const dryRun = args.dryRun !== false;
	const ws = await openCliWorkspace(deps, args);
	const { cli } = ws;
	if (!cli.supportsTemplates) {
		throw new CcError(
			"CC_CLI_TOO_OLD",
			`@figma/code-connect ${cli.version} can't publish template files (they need 1.4.2 or later). Upgrade @figma/code-connect in the repo.`,
		);
	}
	const plan = planCliRun(ws.cfg, ws.index, cli, "publish", args.files, { root: ws.root, ...(args.label ? { label: args.label } : {}) });
	const warnings = [...plan.warnings];
	const notes = [...plan.notes];
	const labelArgs = args.label ? ["--label", args.label] : [];
	const cliOut = { version: cli.version, path: cli.packageRel };

	if (plan.files.length === 0) {
		const empty: PublishReport = {
			dryRun,
			cli: cliOut,
			docs: [],
			count: 0,
			config: configReport(ws, plan),
			skipped: plan.skipped,
			unreadable: [],
			lint: { skipped: "Nothing to publish." },
			warnings,
			notes: [...notes, NO_FILES_NOTE],
			exitCode: null,
			log: "",
			next: "Add template files to codeConnect.include (generate them with the figma_generate_code_connect tool), then run the dry run again.",
		};
		return okResult(empty);
	}

	// Real-run preconditions that need no spawn come first.
	const token = checkToken(deps);
	const bound = boundArgs(ws, args);
	let known: PlanSummary | undefined;
	if (!dryRun) {
		if (!token.ok) throw token.error;
		if (!args.planId) throw new CcError("CC_PLAN_REQUIRED", "A real publish needs the planId of a dry run made in this session.");
		known = getPlan(args.planId);
		if (!known || known.kind !== "publish") {
			throw new CcError(
				"CC_PLAN_UNKNOWN",
				"This planId wasn't issued by a publish dry run in this server session, or it expired (plans last 30 minutes).",
			);
		}
		const mismatch = argsMismatch(known, bound, "the figma_publish_code_connect tool");
		if (mismatch) throw mismatch;
	}

	const runCtx = { projectDirAbs: ws.projectAbs, root: ws.root };
	const stats = planFileStats(ws.index, plan);
	const cacheKey = parseCacheKey({ cliId: cli.cliId, sanitizedHash: plan.sanitizedHash, args: labelArgs, files: stats });
	// A dry run always parses: it's what the person reviews, and files no stat
	// covers (helpers, batch templates) may have changed. The cache only saves
	// the real run's confirm round trip a spawn; that pass parses again anyway.
	let parse = dryRun ? undefined : getCachedParse(cacheKey);
	const parsedFromCache = parse !== undefined;
	if (!parse || !hasProbedFlags(cli, "publish") || !hasProbedFlags(cli, "parse")) {
		const gate = requireCliTrust(server, ctx, cli, {
			withToken: false,
			op: "It parses your Code Connect files (without your token).",
			repo: ws.repoLabel,
		});
		if (!gate.proceed) return gate.result;
	}
	const wanted = [
		...(args.label ? ["--label"] : []),
		...(args.force ? ["--force"] : []),
		...(args.batchSize ? ["--batch-size"] : []),
		...(args.allowUnreadableFiles ? [] : ["--exit-on-unreadable-files"]),
	];
	requireFlags(await probeFlags(ws.cliPorts, cli, "publish", runCtx), wanted, "publish", cli);
	requireFlags(await probeFlags(ws.cliPorts, cli, "parse", runCtx), ["--outFile", ...(args.label ? ["--label"] : [])], "parse", cli);
	if (!parse) parse = await parseRun(ws, plan, labelArgs, cacheKey);
	const { parsed } = parse;
	notes.push(...parsed.notes);

	const lint = await lintPlanned(deps, ws, plan, { enabled: args.lint !== false, ...(args.fileKey ? { fileKey: args.fileKey } : {}) });
	notes.push(...lint.notes);

	const planIdFor = (cliDocs: readonly CliDoc[]) =>
		computePlanId("publish", {
			project: ws.projectRel,
			sanitizedHash: plan.sanitizedHash,
			cliId: cli.cliId,
			label: args.label ?? null,
			force: args.force === true,
			batchSize: args.batchSize ?? null,
			allowUnreadableFiles: args.allowUnreadableFiles === true,
			files: plan.files,
			docs: canonicalDocs(cliDocs, ws.root),
		});
	const planId = planIdFor(parsed.docs);
	const docs = docsOut(parsed.docs);
	const labels = [...new Set(docs.map((d) => d.label))].sort();
	const report: PublishReport = {
		dryRun,
		planId,
		cli: cliOut,
		docs,
		count: docs.length,
		config: configReport(ws, plan),
		skipped: plan.skipped,
		unreadable: parsed.unreadable,
		lint: lint.report,
		warnings,
		notes,
		exitCode: parse.exitCode,
		log: parse.log,
		...(parse.logTruncated ? { logTruncated: true } : {}),
		next: "",
	};
	const unreadableBlocks = parsed.unreadable.length > 0 && !args.allowUnreadableFiles;
	const lintBlocks = lint.blocking.length > 0 && !args.ignoreLintErrors;

	if (dryRun) {
		const linted = !("skipped" in lint.report);
		registerPlan(planId, {
			kind: "publish",
			project: ws.projectRel,
			count: docs.length,
			labels,
			args: bound,
			// A count from a partial lint is a lower bound; only a lint that reached
			// every doc lets a real run with lint: false skip linting again.
			lintBlocking: linted ? lint.blocking.length : null,
			lintComplete: linted && lint.unlinted === 0,
		});
		if (args.lint === false) {
			notes.push(
				"lint: false: the docs weren't linted, so the real publish lints them against the live components (keep lint on for it) or needs ignoreLintErrors: true.",
			);
		} else if (lint.unlinted > 0) {
			notes.push(
				`${plural(lint.unlinted, "doc")} couldn't be linted against the live components; the real publish refuses until they can be (or pass ignoreLintErrors: true on it).`,
			);
		}
		if (!token.ok) {
			notes.push(
				token.error.code === "CC_TOKEN_MISSING"
					? "FIGMA_ACCESS_TOKEN isn't set: the real publish will need it (a personal access token with Code Connect: Write and File content: Read)."
					: `The real publish will be refused: ${token.error.message}`,
			);
		}
		report.next = dryRunNext(planId, docs.length, unreadableBlocks ? parsed.unreadable.length : 0, lintBlocks ? lint.blocking : []);
		return okResult(trimReport(report));
	}

	if (planId !== args.planId) {
		throw new CcError(
			"CC_PLAN_MISMATCH",
			"The Code Connect files or the CLI changed since the dry run. Run the dry run again and review it.",
		);
	}
	if (unreadableBlocks) {
		throw new CcError(
			"CC_UNREADABLE_FILES",
			`The CLI couldn't read ${plural(parsed.unreadable.length, "file")} (e.g. ${parsed.unreadable[0].file}), so nothing was published.`,
			"Fix those files, or pass allowUnreadableFiles: true to publish the rest (it changes the plan: run the dry run again).",
		);
	}
	if (lintBlocks) {
		const codes = [...new Set(lint.blocking.map((i) => i.code))].slice(0, 5).join(", ");
		throw new CcError(
			"CC_LINT_BLOCKED",
			`${plural(lint.blocking.length, "lint error")} in the files to publish (${codes}), so nothing was published.`,
			"Fix them (the dry run lists them under lint.issues), or pass ignoreLintErrors: true to publish anyway.",
		);
	}
	// The gate fails closed: lint that couldn't run (Figma unreadable, docs past
	// the file cap, another file than fileKey) is not a pass, and lint: false
	// only skips linting again when a dry run of this plan linted every doc and
	// found nothing (dry runs only ever add to what the plan records).
	const knownErrors = known?.lintBlocking ?? null;
	if (!args.ignoreLintErrors) {
		if (args.lint === false && knownErrors !== null && knownErrors > 0) {
			throw new CcError(
				"CC_LINT_BLOCKED",
				`A dry run of this plan found ${plural(knownErrors, "lint error")} in the files to publish; lint: false doesn't skip them, so nothing was published.`,
				"Fix them, or pass ignoreLintErrors: true to publish anyway.",
			);
		}
		if (args.lint === false && known?.lintComplete !== true) {
			throw new CcError(
				"CC_LINT_BLOCKED",
				"No dry run of this plan linted every doc against the live Figma components, and lint: false skips linting now, so nothing was published.",
				"Run the real publish with lint on (the default) when Figma can be read, or pass ignoreLintErrors: true to publish without that check.",
			);
		}
		if (args.lint !== false && lint.unlinted > 0) {
			throw new CcError(
				"CC_LINT_BLOCKED",
				`${plural(lint.unlinted, "Code Connect doc")} couldn't be linted against the live Figma components just now (${"skipped" in lint.report ? lint.report.skipped : lint.notes.join(" ") || "not reached"}), so nothing was published.`,
				"Try again when Figma can be read (open the library with the Desktop Bridge, or set FIGMA_ACCESS_TOKEN), or pass ignoreLintErrors: true to publish without that check.",
			);
		}
	}
	if (parsed.docs.length === 0) {
		throw new CcError("CC_DOCS_REQUIRED", "The CLI found no Code Connect docs in these files, so there is nothing to publish.");
	}
	if (isCliBusy(ws.projectAbs)) {
		throw new CcError("CC_BUSY", "Another Code Connect CLI run is already in progress for this project.", "Wait for it to finish, then try again.");
	}

	const lintCaveat = lintCaveatText(args, lint, known);
	const message = `Publish Code Connect for ${plural(docs.length, "component")} (label: ${dialogList(labels)}) to ${libraryText(parsed.docs, lint.fileNames)}? ${cliSentence(cli, true, ws.repoLabel)} It replaces the published Dev Mode snippets for these components and this label for everyone who uses the library. On a Professional plan, the first publish sets the plan's active library and framework; changing it later needs a plan admin.${args.force ? " It also replaces mappings created in Figma's UI." : ""}${lintCaveat}`;
	const step = confirmStep(server, ctx as Parameters<typeof confirmStep>[1], `confirm_publish_code_connect_${planId}`, {
		message,
		fields: { confirm: { type: "boolean", title: "Publish to Figma", default: false } },
		required: ["confirm"],
	});
	if (step.status === "ask") return step.result;
	if (step.status === "declined" || step.status === "cancelled") return notConfirmedResult("publishing Code Connect", step);
	if (step.status === "accepted") {
		if (step.content.confirm !== true) return notConfirmedResult("publishing Code Connect", { status: "declined" });
		// The confirm said it runs with the token.
		trustCli(cli.cliId, true);
	}

	const publishToken = token.ok ? token.token : "";
	// What gets published must be what was reviewed. A parse served from the
	// cache (the dry run's, or one made before the person answered) can be
	// stale for files no stat covers, so the pass that spawns publish parses
	// again unless this very call just parsed and nobody was waited on.
	const reparse = parsedFromCache || step.status === "accepted";
	const fresh = async (): Promise<readonly CliDoc[]> => {
		if (!reparse) return parsed.docs;
		const again = (await parseRun(ws, plan, labelArgs, cacheKey)).parsed;
		if (planIdFor(again.docs) !== planId) {
			throw new CcError(
				"CC_PLAN_MISMATCH",
				"The Code Connect files (or files they import) changed since the dry run, so nothing was published. Run the dry run again and review it.",
			);
		}
		return again.docs;
	};
	return runAsTaskIfSupported(
		ctx,
		(signal) => guardedResult("publish", () => realPublish(ws, plan, args, labelArgs, stats, fresh, publishToken, report, signal)),
		{ statusMessage: "Publishing Code Connect…" },
	);
}

async function parseRun(ws: CliWorkspace, plan: CliRunPlan, labelArgs: string[], cacheKey: string): Promise<CachedParse> {
	const hasParserFiles = ws.index.files.some((f) => plan.files.includes(f.file) && f.kind === "parser-file");
	const timeoutMs = ws.cli.major === 1 && hasParserFiles ? LIMITS.cliParseTimeoutV1ParsersMs : LIMITS.cliParseTimeoutMs;
	// No token: parsing reads files only, and a dry run must not hand the token to repo code.
	const run = await runCli(
		ws.cliPorts,
		ws.cli,
		{ sub: "parse", flags: labelArgs },
		{ plan, projectDirAbs: ws.projectAbs, root: ws.root, outFile: true, timeoutMs },
	);
	assertRunFinished(run, "`figma connect parse`", timeoutMs);
	const parsed = parseParseOutput(run, { root: ws.root });
	const log = runLog(run);
	const value: CachedParse = { parsed, exitCode: run.exitCode, log: log.log, ...(log.logTruncated ? { logTruncated: true } : {}) };
	setCachedParse(cacheKey, value);
	return value;
}

async function realPublish(
	ws: CliWorkspace,
	plan: CliRunPlan,
	args: PublishArgs,
	labelArgs: string[],
	stats: ReturnType<typeof planFileStats>,
	freshDocs: () => Promise<readonly CliDoc[]>,
	token: string,
	report: PublishReport,
	signal: AbortSignal,
): Promise<PublishReport> {
	const docs = await freshDocs();
	// Batch templates are read by the CLI but aren't plan files; stat them now too.
	const batchTemplates = [...new Set(docs.map((d) => d._batchTemplateFilePath).filter((f): f is string => typeof f === "string" && f.length > 0))];
	const extra: Array<{ file: string; size: number; mtimeMs: number }> = [];
	for (const file of batchTemplates) {
		const st = await ws.fs.lstat(fromRepoRelative(ws.root, file));
		extra.push({ file, size: st?.isFile ? st.size : -1, mtimeMs: st?.isFile ? st.mtimeMs : -1 });
	}
	// The CLI re-reads the files; refuse if they changed after the planId check.
	if (!(await filesUnchanged(ws.fs, ws.root, [...stats, ...extra]))) {
		throw new CcError("CC_PLAN_MISMATCH", "A Code Connect file changed while publishing was being confirmed. Run the dry run again and review it.");
	}
	const flags = [
		...labelArgs,
		...(args.force ? ["--force"] : []),
		...(args.batchSize ? ["--batch-size", String(args.batchSize)] : []),
		...(args.allowUnreadableFiles ? [] : ["--exit-on-unreadable-files"]),
	];
	const run = await runCli(
		ws.cliPorts,
		ws.cli,
		{ sub: "publish", flags },
		{ plan, projectDirAbs: ws.projectAbs, root: ws.root, token, timeoutMs: LIMITS.cliPublishTimeoutMs, signal },
	);
	if (run.cancelled || run.overflow || run.spawnError) assertRunFinished(run, "`figma connect publish`");
	const pub = parsePublishOutput(run, docs, ws.cli.major);
	const ok =
		run.exitCode === 0 &&
		!run.timedOut &&
		pub.failed.length === 0 &&
		pub.uiConflicts.length === 0 &&
		pub.unreported.length === 0 &&
		pub.validationFailures.length === 0 &&
		pub.published.length === docs.length;

	// The lasting plan change goes first: it outlives this publish.
	const warnings: string[] = [];
	if (pub.activeSelection) {
		warnings.push(
			`This publish set the Professional plan's active Code Connect library (${pub.activeSelection.library}) and framework (${pub.activeSelection.framework}). Changing it later needs a plan admin.`,
		);
	}
	if (pub.proPlanRestricted) {
		warnings.push(
			"Your Professional plan supports Code Connect for one library and one framework; these components are outside the plan's active library or framework. A plan admin can change it in Figma's Code Connect settings.",
		);
	}
	if (pub.uiConflicts.length && !args.force) {
		warnings.push(
			`${plural(pub.uiConflicts.length, "component")} already ${pub.uiConflicts.length === 1 ? "has" : "have"} a mapping made in Figma's UI for this label and ${pub.uiConflicts.length === 1 ? "was" : "were"} not published. To replace those mappings, run a dry run with the same arguments plus force: true, then publish that plan (with those same arguments).`,
		);
	}
	if (pub.unreported.length) {
		warnings.push(
			`Figma didn't report ${plural(pub.unreported.length, "doc")} as published or failed; treat ${pub.unreported.length === 1 ? "it" : "them"} as not published.`,
		);
	}
	if (pub.httpStatus === 403) warnings.push("Figma refused the request (403): the token needs Code Connect: Write and File content: Read.");
	if (run.timedOut) {
		warnings.push(
			`The CLI didn't finish within ${LIMITS.cliPublishTimeoutMs / 1000} s and was stopped; some components may have been published. Run a dry run and publish again.`,
		);
	}
	const log = runLog(run);
	const out: PublishReport = {
		...report,
		dryRun: false,
		publish: {
			ok,
			...(pub.activeSelection ? { activeSelection: pub.activeSelection } : {}),
			...(pub.proPlanRestricted ? { proPlanRestricted: true } : {}),
			published: pub.published,
			failed: pub.failed,
			uiConflicts: pub.uiConflicts,
			unreported: pub.unreported,
			validationFailures: pub.validationFailures,
		},
		warnings: [...warnings, ...report.warnings],
		exitCode: run.exitCode,
		...(run.timedOut ? { timedOut: true } : {}),
		log: log.log,
		next: ok
			? "Published. Check the components in Dev Mode, or render snippets on Figma's servers with the figma_preview_code_connect tool."
			: `Not everything was published (see publish.failed, uiConflicts, unreported and validationFailures${pub.requestError ? `; the CLI said: ${pub.requestError}` : ""}). Fix the cause, run a new dry run and publish that plan.`,
	};
	if (log.logTruncated) out.logTruncated = true;
	else delete out.logTruncated;
	return trimReport(out);
}

/**
 * What the confirm says about lint: the errors being published anyway (by
 * count, from this run or the dry run), docs that weren't linted, or that this
 * run relied on the dry run's complete, clean lint.
 */
function lintCaveatText(args: PublishArgs, lint: Pick<LintOutcome, "report" | "blocking" | "unlinted">, known: PlanSummary | undefined): string {
	const parts: string[] = [];
	if (args.lint === false) {
		const found = known?.lintBlocking ?? null;
		if (found !== null && found > 0) {
			parts.push(`A dry run found ${plural(found, "lint error")} in these files; ${found === 1 ? "it is" : "they are"} being ignored (ignoreLintErrors) and weren't checked again.`);
		}
		if (known?.lintComplete !== true) parts.push("The files weren't all linted against the live components (lint: false, ignoreLintErrors).");
		else if (found === 0) parts.push("This run skipped lint (lint: false); the dry run linted every doc against the live components and found no errors.");
	} else {
		if (lint.blocking.length) {
			parts.push(`${plural(lint.blocking.length, "lint error")} ${lint.blocking.length === 1 ? "is" : "are"} being ignored (ignoreLintErrors).`);
		}
		if ("skipped" in lint.report) parts.push("The files couldn't be linted against the live components (ignoreLintErrors).");
		else if (lint.unlinted > 0) parts.push(`${plural(lint.unlinted, "doc")} couldn't be linted against the live components (ignoreLintErrors).`);
	}
	return parts.length ? ` ${parts.join(" ")}` : "";
}

function dryRunNext(planId: string, count: number, unreadable: number, blocking: LintIssue[]): string {
	const same = `call figma_publish_code_connect again with the same arguments as this dry run, plus dryRun: false and planId: "${planId}"`;
	if (unreadable || blocking.length) {
		const parts: string[] = [];
		if (unreadable) {
			parts.push(`${plural(unreadable, "unreadable file")}: fix them, or run a new dry run with allowUnreadableFiles: true (it changes the plan)`);
		}
		if (blocking.length) {
			parts.push(`${plural(blocking.length, "lint error")}: fix them, or add ignoreLintErrors: true to the real run (no new dry run needed)`);
		}
		return `Dry run only; nothing was published. A real publish would be refused because of ${parts.join("; and ")}. Then ${same} (the person is asked to confirm).`;
	}
	return `Dry run only; nothing was published. Review the ${plural(count, "doc")} and the lint issues, then ${same} to publish (the person is asked to confirm).`;
}

/** Past 100 KB: the log, then lint issues beyond 200, then docs beyond 500 (count stays exact). */
function trimReport(r: PublishReport): PublishReport {
	if (jsonBytes(r) <= LIMITS.responseIdealBytes) return r;
	r.log = "";
	r.logTruncated = true;
	r.truncated = true;
	if (jsonBytes(r) <= LIMITS.responseIdealBytes) return r;
	if ("issues" in r.lint && r.lint.issues.length > 200) r.lint.issues = r.lint.issues.slice(0, 200);
	if (jsonBytes(r) <= LIMITS.responseIdealBytes) return r;
	if (r.docs.length > 500) r.docs = r.docs.slice(0, 500);
	if (jsonBytes(r) <= LIMITS.responseHardBytes) return r;
	r.docs = r.docs.slice(0, 100);
	if ("issues" in r.lint) r.lint.issues = r.lint.issues.slice(0, 50);
	return r;
}
