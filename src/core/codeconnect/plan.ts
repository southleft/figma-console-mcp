/**
 * Content-bound plan ids for real publish/unpublish runs (spec §5.7, D6).
 *
 * A dry run computes a planId from everything that decides what a real run
 * would send: the CLI's own parse of the files (every published field, minus
 * metadata.cliVersion), the sanitized config, the options and the CLI's
 * identity. The real run recomputes it and refuses on any difference, so it
 * publishes exactly what was reviewed. Plans live in this process only: a
 * planId from another process (or a transcript) is unknown here.
 *
 * The registry is module-level on purpose: the local HTTP transport builds one
 * McpServer per session, and a dry run and its real run may arrive on
 * different server instances of the same process.
 */

import * as nodePath from "node:path";
import type { CliDoc, ParsedParse } from "./cli-output.js";
import { CcError } from "./errors.js";
import { canonicalJson, sha256Hex } from "./hash.js";
import { LIMITS } from "./limits.js";
import { isInside, toRepoRelative } from "./paths.js";

export type CanonicalDoc = Record<string, unknown>;

let now: () => number = () => Date.now();

/** Tests move the clock to check expiry. */
export function setPlanClockForTesting(clock: (() => number) | null): void {
	now = clock ?? (() => Date.now());
}

function relPath(v: unknown, root: string | undefined): unknown {
	if (typeof v !== "string") return v;
	if (v.startsWith("<repo>/")) return v.slice(7);
	if (root && nodePath.isAbsolute(v) && isInside(root, v)) return toRepoRelative(root, v);
	return v;
}

/**
 * The CLI's docs as they bear on what gets published: `metadata.cliVersion`
 * removed (a CLI upgrade alone shouldn't invalidate a review; the CLI identity
 * is in the plan anyway), file paths repo-relative, docs sorted.
 */
export function canonicalDocs(docs: readonly CliDoc[], root?: string): CanonicalDoc[] {
	const out = docs.map((d) => {
		const c: CanonicalDoc = { ...d };
		c._codeConnectFilePath = relPath(d._codeConnectFilePath, root);
		c._batchTemplateFilePath = relPath(d._batchTemplateFilePath, root);
		if (d.metadata && typeof d.metadata === "object") {
			const { cliVersion: _drop, ...rest } = d.metadata as Record<string, unknown>;
			if (Object.keys(rest).length) c.metadata = rest;
			else delete c.metadata;
		}
		return c;
	});
	return out
		.map((c) => ({ c, key: canonicalJson(c) }))
		.sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0))
		.map((x) => x.c);
}

export function computePlanId(kind: "publish" | "unpublish", parts: Record<string, unknown>): string {
	return `ccp_${sha256Hex(canonicalJson({ ...parts, kind })).slice(0, 20)}`;
}

// ---------------------------------------------------------------------------
// Plan registry (LRU 50, TTL 30 min)
// ---------------------------------------------------------------------------

export interface PlanSummary {
	kind: "publish" | "unpublish";
	/** Repo-relative project folder. */
	project: string;
	count: number;
	labels: string[];
	mode?: "files" | "node";
	/**
	 * The dry run's arguments that the planId binds, normalized, so a real run
	 * that leaves one out (or changes it) is told which one, instead of a
	 * misleading "files changed".
	 */
	args?: Record<string, unknown>;
	/**
	 * The most doc-scope lint errors any dry run of this plan found (a lower
	 * bound when the lint wasn't complete); null when none of them linted.
	 */
	lintBlocking?: number | null;
	/**
	 * A dry run of this plan linted every doc that has a Figma URL against the
	 * live components. Only then can a real run with lint: false rely on the
	 * dry run's count instead of linting again.
	 */
	lintComplete?: boolean;
}

const PLANS = new Map<string, { summary: PlanSummary; expires: number }>();

/** Names of the bound arguments whose values differ between the dry run and now. */
export function differingPlanArgs(stored: Record<string, unknown> | undefined, current: Record<string, unknown>): string[] {
	if (!stored) return [];
	const keys = new Set([...Object.keys(stored), ...Object.keys(current)]);
	return [...keys].filter((k) => canonicalJson(stored[k] ?? null) !== canonicalJson(current[k] ?? null)).sort();
}

/** A real run whose arguments differ from its dry run's: name them instead of "something changed". */
export function argsMismatch(summary: PlanSummary, current: Record<string, unknown>, tool: string): CcError | null {
	const diff = differingPlanArgs(summary.args, current);
	if (!diff.length) return null;
	return new CcError(
		"CC_PLAN_MISMATCH",
		`${diff.join(", ")} ${diff.length === 1 ? "differs" : "differ"} from the dry run that issued this planId.`,
		`Call ${tool} again with the same arguments as the dry run, plus dryRun: false and the planId (or run a new dry run with the new arguments and review it).`,
	);
}

/**
 * Lint knowledge only accumulates across dry runs of one plan: a later dry run
 * that linted less (Figma unreadable, docs outside fileKey) or found fewer
 * errors can't lower the count an earlier one recorded, and a complete lint
 * stays recorded.
 */
function mergeLint(prev: PlanSummary, next: PlanSummary): PlanSummary {
	const out: PlanSummary = { ...next };
	const counts = [prev.lintBlocking, next.lintBlocking].filter((n): n is number => typeof n === "number");
	if (counts.length) out.lintBlocking = Math.max(...counts);
	if (prev.lintComplete === true || next.lintComplete === true) out.lintComplete = true;
	return out;
}

export function registerPlan(planId: string, summary: PlanSummary): void {
	// An expired plan is gone: its lint is too old to carry over.
	const prevEntry = PLANS.get(planId);
	if (prevEntry && prevEntry.expires > now()) summary = mergeLint(prevEntry.summary, summary);
	PLANS.delete(planId);
	PLANS.set(planId, { summary, expires: now() + LIMITS.planRegistryTtlMs });
	while (PLANS.size > LIMITS.planRegistryEntries) PLANS.delete(PLANS.keys().next().value as string);
}

export function getPlan(planId: string): PlanSummary | undefined {
	const e = PLANS.get(planId);
	if (!e) return undefined;
	if (e.expires <= now()) {
		PLANS.delete(planId);
		return undefined;
	}
	// Refresh recency (LRU), not the expiry: a plan is good for 30 minutes from its dry run.
	PLANS.delete(planId);
	PLANS.set(planId, e);
	return e.summary;
}

// ---------------------------------------------------------------------------
// Parse cache (120 s): the confirm round trip re-runs the handler from the
// top, and nothing has changed in between, so it shouldn't spawn the CLI again.
// ---------------------------------------------------------------------------

export interface CachedParse {
	parsed: ParsedParse;
	exitCode: number | null;
	log: string;
	logTruncated?: boolean;
}

const PARSES = new Map<string, { value: CachedParse; expires: number }>();
const MAX_PARSES = 20;

export function parseCacheKey(parts: {
	cliId: string;
	sanitizedHash: string;
	args: readonly string[];
	files: ReadonlyArray<{ file: string; size: number; mtimeMs: number }>;
}): string {
	return sha256Hex(canonicalJson(parts));
}

export function getCachedParse(key: string): CachedParse | undefined {
	const e = PARSES.get(key);
	if (!e) return undefined;
	if (e.expires <= now()) {
		PARSES.delete(key);
		return undefined;
	}
	return e.value;
}

export function setCachedParse(key: string, value: CachedParse): void {
	PARSES.delete(key);
	PARSES.set(key, { value, expires: now() + LIMITS.parseCacheTtlMs });
	while (PARSES.size > MAX_PARSES) PARSES.delete(PARSES.keys().next().value as string);
}

export function clearPlanStateForTesting(): void {
	PLANS.clear();
	PARSES.clear();
	now = () => Date.now();
}
