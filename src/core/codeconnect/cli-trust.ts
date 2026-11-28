/**
 * The CLI trust gate (spec §5.2, D3).
 *
 * `node_modules/@figma/code-connect/dist/cli.js` is whatever the repo holds,
 * so the first spawn of a given CLI in this server process asks the PERSON
 * (an elicitation form the agent can't answer) whether they trust it. The
 * identity is the exact file: realpath, version, size and mtime. Change any of
 * them and the person is asked again.
 *
 * The dialog names the repository folder itself (home shown as ~), not just a
 * repo-relative CLI path that reads the same in every repo: that is what lets
 * the person tell their own project from a prompt-injected repoRoot such as a
 * freshly cloned kit in ~/Downloads.
 *
 * Trust is scoped: accepting a dialog that said the CLI runs without the token
 * (a publish or unpublish dry run) doesn't cover a run with the token
 * (preview, the real publish/unpublish); that asks again with the token
 * wording.
 *
 * Clients without forms (or FIGMA_CONSOLE_CONFIRM_DESTRUCTIVE=off) skip the
 * dialog; the host's own prompt for a destructive tool is the gate there.
 */

import type { McpServer } from "@modelcontextprotocol/server";
import { confirmStep, fingerprint, notConfirmedResult } from "../confirm.js";
import type { CliInfo } from "./types.js";

/** cliId → whether the person agreed to runs with the token. */
const TRUSTED = new Map<string, { withToken: boolean }>();

/** True when the person trusted this CLI for this kind of run (with the token or not). */
export function isCliTrusted(cliId: string, withToken = false): boolean {
	const t = TRUSTED.get(cliId);
	return !!t && (t.withToken || !withToken);
}

/** Record trust; never narrows trust already given. */
export function trustCli(cliId: string, withToken: boolean): void {
	const prev = TRUSTED.get(cliId);
	TRUSTED.set(cliId, { withToken: withToken || prev?.withToken === true });
}

export function clearCliTrustForTesting(): void {
	TRUSTED.clear();
}

const DISPLAY_MAX = 200;
// Control, line-break, bidi (embedding, override, isolate, marks) and
// zero-width characters: text chosen by an attacker (a folder name, a
// package.json version, a config label, a Figma name) must not reshape or
// hide part of the dialog.
const UNSAFE_DISPLAY = new RegExp(
	"[\\u0000-\\u001f\\u007f-\\u009f\\u061c\\u180e\\u200b-\\u200f\\u2028-\\u202e\\u2060-\\u206f\\ufeff\\ufff9-\\ufffb]",
	"g",
);

/**
 * Any repo- or Figma-controlled value as a dialog shows it: unsafe characters
 * replaced with "?", double quotes neutralized (so a value can't close the
 * quotes the dialog puts around another one), and capped at `max` code
 * points. `middle` keeps both ends of a long path visible.
 */
export function dialogText(value: string, max = 120, opts: { middle?: boolean } = {}): string {
	const chars = Array.from(String(value).replace(UNSAFE_DISPLAY, "?").replace(/"/g, "'"));
	if (chars.length <= max) return chars.join("");
	if (opts.middle) {
		const head = Math.floor((max - 1) * 0.3);
		return `${chars.slice(0, head).join("")}…${chars.slice(-(max - 1 - head)).join("")}`;
	}
	return `${chars.slice(0, max - 1).join("")}…`;
}

/** Plain label-like values (React, Web Components, SwiftUI) are shown bare; anything else in quotes. */
const PLAIN_VALUE = /^[A-Za-z0-9][A-Za-z0-9 ._+-]{0,39}$/;

/**
 * A short value inside a dialog sentence. Anything that isn't a plain word
 * (parentheses, punctuation, prose) is quoted, so text like `React) to a
 * private sandbox only. (` reads as one odd value, not as part of the
 * sentence around it.
 */
export function dialogValue(value: string, max = 60): string {
	const shown = dialogText(value, max);
	return shown === value && PLAIN_VALUE.test(value) ? shown : `"${shown}"`;
}

/** Up to `maxItems` values joined with ", " (each through dialogValue), with "and N more". */
export function dialogList(values: readonly string[], maxItems = 5): string {
	const shown = values.slice(0, maxItems).map((v) => dialogValue(v));
	return `${shown.join(", ")}${values.length > maxItems ? ` and ${values.length - maxItems} more` : ""}`;
}

/**
 * The repository folder as dialogs show it: the realpath with the home folder
 * as "~" (absolute otherwise), unsafe characters replaced, quotes neutralized,
 * and the middle trimmed when long so the last folder name stays visible.
 */
export function repoDisplayPath(root: string, homedir: string): string {
	let shown = root;
	const home = homedir.replace(/[\\/]+$/, "");
	if (home && (root === home || root.startsWith(`${home}/`) || root.startsWith(`${home}\\`))) {
		shown = `~${root.slice(home.length)}`;
	}
	return dialogText(shown, DISPLAY_MAX, { middle: true });
}

/** The CLI's package folder and version as dialogs show them; both come from the repo. */
function cliLabel(cli: Pick<CliInfo, "packageRel" | "version">): { path: string; version: string } {
	return { path: dialogText(cli.packageRel, DISPLAY_MAX, { middle: true }), version: dialogText(cli.version, 80) };
}

export function cliTrustText(cli: Pick<CliInfo, "packageRel" | "version">, opts: { withToken: boolean; repo: string }): string {
	const c = cliLabel(cli);
	return `This runs the Code Connect CLI installed in the repository "${dialogText(opts.repo, DISPLAY_MAX, { middle: true })}" (${c.path}, v${c.version}). It's code from that folder${opts.withToken ? " and runs with your Figma access token" : ""}. Only continue if you trust this repository.`;
}

/** The CLI sentence of an operation confirm: the full trust text the first time (for this kind of run), a reminder after. */
export function cliSentence(cli: Pick<CliInfo, "cliId" | "packageRel" | "version">, withToken: boolean, repo: string): string {
	const c = cliLabel(cli);
	return isCliTrusted(cli.cliId, withToken)
		? `This runs ${c.path} v${c.version} from "${dialogText(repo, DISPLAY_MAX, { middle: true })}"${withToken ? " with your Figma token" : ""}.`
		: cliTrustText(cli, { withToken, repo });
}

export type TrustGate = { proceed: true } | { proceed: false; result: unknown };

/**
 * Call before any spawn of the CLI (including `--help` probes). Returns the
 * result to send back when the handler must stop here: the elicitation ask, or
 * "not confirmed".
 */
export function requireCliTrust(
	server: McpServer | undefined,
	ctx: unknown,
	cli: Pick<CliInfo, "cliId" | "packageRel" | "version">,
	opts: { withToken: boolean; op: string; repo: string },
): TrustGate {
	if (isCliTrusted(cli.cliId, opts.withToken)) return { proceed: true };
	const step = confirmStep(
		server,
		ctx as Parameters<typeof confirmStep>[1],
		`confirm_cc_cli_${fingerprint(cli.cliId, opts.op, opts.withToken ? "token" : "no-token", opts.repo)}`,
		{
			message: `${cliTrustText(cli, { withToken: opts.withToken, repo: opts.repo })} ${opts.op}`,
			fields: { confirm: { type: "boolean", title: "Run the CLI", default: false } },
			required: ["confirm"],
		},
	);
	if (step.status === "ask") return { proceed: false, result: step.result };
	if (step.status === "declined" || step.status === "cancelled") {
		return { proceed: false, result: notConfirmedResult("running the Code Connect CLI", step) };
	}
	if (step.status === "accepted") {
		if (step.content.confirm !== true) {
			return { proceed: false, result: notConfirmedResult("running the Code Connect CLI", { status: "declined" }) };
		}
		trustCli(cli.cliId, opts.withToken);
	}
	return { proceed: true };
}
