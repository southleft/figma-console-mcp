/**
 * Generator self-check (spec §6.1.1 step 8): before generate writes a
 * template, the emitted text must re-parse as exactly one doc with the
 * expected url and no doc-scope errors, and must render statically against
 * the component's default variant and each non-default VARIANT option with no
 * approximation other than slot placeholders and unconnected nested instances
 * (both depend on file data, not on the generator).
 *
 * Nested docs are deliberately not resolved here, so another team's template
 * can't fail our check.
 */

import type { LoadedConfig } from "./config.js";
import { renderTemplate } from "./render.js";
import { virtualInstanceFromContext } from "./render.js";
import { parseCodeConnectSource } from "./scan.js";
import type { Approximation, CodeConnectDoc, FigmaComponentContext } from "./types.js";

const ACCEPTED: ReadonlySet<Approximation["kind"]> = new Set(["slot-placeholder", "unconnected-nested"]);

export interface SelfCheckInput {
	content: string;
	/** Repo-relative output path (its name decides template vs not-template). */
	path: string;
	cfg: LoadedConfig;
	root: string;
	url: string;
	figma: FigmaComponentContext;
	/** Snippet language for placeholders (jsx, html…). */
	language: string;
	maxVariants?: number;
}

export interface SelfCheckResult {
	ok: boolean;
	doc?: CodeConnectDoc;
	approximations: Approximation[];
	renders: Array<{ variant: string; status: string; code?: string }>;
	problems: string[];
}

export function selfCheckTemplate(input: SelfCheckInput): SelfCheckResult {
	const problems: string[] = [];
	const approximations: Approximation[] = [];
	const renders: SelfCheckResult["renders"] = [];
	const parsed = parseCodeConnectSource(input.path, input.content, { cfg: input.cfg, root: input.root });
	if (parsed.kind !== "template") problems.push(`The output isn't recognised as a template (${parsed.kind}).`);
	if (parsed.docs.length !== 1) problems.push(`Expected one doc, found ${parsed.docs.length}.`);
	const doc = parsed.docs[0];
	if (doc) {
		if (doc.url !== input.url) problems.push("The parsed url differs from the one written.");
		for (const issue of doc.issues) if (issue.severity === "error") problems.push(`${issue.code}: ${issue.message}`);
	}
	for (const issue of parsed.issues) if (issue.severity === "error") problems.push(`${issue.code}: ${issue.message}`);
	if (!doc || problems.length) return { ok: false, ...(doc ? { doc } : {}), approximations, renders, problems };

	const variants: Array<{ label: string; values: Record<string, string> }> = [{ label: "default", values: {} }];
	const max = input.maxVariants ?? 10;
	for (const p of input.figma.properties) {
		if (p.type !== "VARIANT" || p.via) continue;
		const def = input.figma.defaultVariant?.values[p.name] ?? String(p.defaultValue);
		for (const o of p.options ?? []) {
			if (variants.length > max) break;
			if (o !== def) variants.push({ label: `${p.base}=${o}`, values: { [p.base]: o } });
		}
	}
	for (const v of variants) {
		const r = renderTemplate(doc, virtualInstanceFromContext(input.figma, v.values), {
			resolveDoc: () => null,
			language: input.language,
		});
		renders.push({ variant: v.label, status: r.status, ...(r.code !== undefined ? { code: r.code } : {}) });
		if (r.status !== "rendered") {
			problems.push(
				`Rendering ${v.label} returned ${r.status}${r.unsupportedAt ? ` (${r.unsupportedAt.construct}, line ${r.unsupportedAt.line})` : ""}${r.notes.length ? `: ${r.notes.join("; ")}` : ""}.`,
			);
			continue;
		}
		for (const a of r.approximations) {
			if (!ACCEPTED.has(a.kind)) problems.push(`Rendering ${v.label} needed an approximation the generator should avoid: ${a.kind} (${a.note})`);
			if (!approximations.some((x) => x.kind === a.kind && x.note === a.note)) approximations.push(a);
		}
	}
	return { ok: problems.length === 0, doc, approximations, renders, problems };
}
