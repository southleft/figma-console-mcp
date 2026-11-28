/**
 * Sanitized CLI config and run plan (spec §4.5).
 *
 * The repo's figma.config.json can make the Code Connect CLI run repo code
 * (parser auto-detection → gradlew / swift run, `parser: "custom"` +
 * `parserCommand`, native-parser path keys) or send the token elsewhere
 * (`apiUrl`). So the CLI never sees that file: it gets one we write, with an
 * explicit in-process parser, an include that is the literal list of files we
 * scanned, and only allowlisted keys. This module decides that config; runCli
 * writes it outside the repo.
 */

import * as nodePath from "node:path";
import { assertApiUrlSafe, type LoadedConfig } from "./config.js";
import { CcError } from "./errors.js";
import { escapeGlobLiteral } from "./glob.js";
import { canonicalJson, sha256Hex } from "./hash.js";
import { LIMITS } from "./limits.js";
import {
	type CodeConnectIndex,
	type IndexedFile,
	notTemplateOnlyIssue,
} from "./scan.js";
import type { CliInfo, LintIssue } from "./types.js";

const posix = nodePath.posix;

export type CliPurpose = "parse" | "publish" | "unpublish-files" | "preview";

export interface CliRunPlan {
	projectDirAbs: string;
	/** Repo-relative files the CLI will see, sorted. */
	files: string[];
	sanitized: { codeConnect: Record<string, unknown> };
	/** sha256 of the sanitized config's canonical JSON. */
	sanitizedHash: string;
	cliParser: "react" | "html";
	skipped: Array<{ file: string; reason: string }>;
	issues: LintIssue[];
	/** Keys of the repo config that the CLI won't see. */
	droppedKeys: string[];
	warnings: string[];
	notes: string[];
}

const LEGACY_TEXT =
	"Old config shape (codeConnect.react / codeConnect.swift). The CLI asks to rewrite it interactively; move those keys up into codeConnect and add parser.";

const NATIVE_FILE = /\.(swift|kt)$/;

function isStringMap(v: unknown): v is Record<string, string> {
	return (
		!!v &&
		typeof v === "object" &&
		!Array.isArray(v) &&
		Object.values(v).every((x) => typeof x === "string")
	);
}

function isStringArrayMap(v: unknown): v is Record<string, string[]> {
	return (
		!!v &&
		typeof v === "object" &&
		!Array.isArray(v) &&
		Object.values(v).every(
			(x) => Array.isArray(x) && x.every((y) => typeof y === "string"),
		)
	);
}

function commandFor(purpose: CliPurpose): string {
	return purpose === "unpublish-files" ? "unpublish" : purpose;
}

function normalizeFilter(entry: string): string {
	return posix.normalize(entry.replace(/\\/g, "/")).replace(/^\.\//, "");
}

/**
 * Plan one CLI run for one config. Throws CC_CONFIG_LEGACY, CC_CONFIG_UNSAFE,
 * CC_PATH_NOT_CODE_CONNECT or CC_CLI_PARSER_UNSUPPORTED before anything is
 * spawned.
 */
export function planCliRun(
	cfg: LoadedConfig,
	index: Pick<CodeConnectIndex, "files">,
	cli: Pick<CliInfo, "major">,
	purpose: CliPurpose,
	filesFilter?: readonly string[],
	opts: { root?: string; label?: string } = {},
): CliRunPlan {
	// 1. Refuse configs the CLI would prompt on or that redirect the token.
	if (cfg.legacy) throw new CcError("CC_CONFIG_LEGACY", LEGACY_TEXT);
	assertApiUrlSafe(cfg);

	const maxFiles =
		purpose === "preview" ? LIMITS.previewMaxFiles : LIMITS.publishFiles;
	if (filesFilter && filesFilter.length > maxFiles) {
		throw new CcError(
			"CC_INPUT_TOO_LARGE",
			`At most ${maxFiles} files can be passed for ${commandFor(purpose)}.`,
		);
	}

	const parser = cfg.effective.parser;
	const reactOrHtml = parser === "react" || parser === "html";
	const parserFilesAllowed =
		reactOrHtml && (cli.major === 1 || purpose === "unpublish-files");
	const cfgFiles = index.files.filter((f) => f.config === cfg.path);

	// 2. Scope: every Code Connect file of this config, or the requested ones.
	let scope: IndexedFile[] = cfgFiles;
	if (filesFilter && filesFilter.length > 0) {
		const byPath = new Map(cfgFiles.map((f) => [f.file, f]));
		scope = [];
		for (const raw of filesFilter) {
			const rel = normalizeFilter(raw);
			const f = byPath.get(rel);
			if (!f || f.kind === "other" || f.kind === "not-template") {
				throw new CcError(
					"CC_PATH_NOT_CODE_CONNECT",
					`${rel.slice(0, 200)} isn't a Code Connect file of the project ${cfg.projectDir}${cfg.path ? ` (${cfg.path})` : ""}.`,
					"List files that the project's include matches and that are templates, batch files or figma.connect files.",
				);
			}
			if (!scope.includes(f)) scope.push(f);
		}
	}

	// 3. Parser files that would need a native build or a shell command.
	const needsNative = scope.filter((f) => f.kind === "parser-file");
	if (
		needsNative.length > 0 &&
		(parser === "swift" || parser === "compose" || parser === "custom")
	) {
		throw new CcError(
			"CC_CLI_PARSER_UNSUPPORTED",
			`${needsNative.length} Code Connect file${needsNative.length === 1 ? "" : "s"} in scope (e.g. ${needsNative[0].file}) need${needsNative.length === 1 ? "s" : ""} the ${parser} parser, which runs a native build or a shell command from the repo. Run \`npx figma connect ${commandFor(purpose)}\` yourself, or migrate them to templates.`,
		);
	}

	const skipped: Array<{ file: string; reason: string }> = [];
	const issues: LintIssue[] = [];
	const files: string[] = [];
	for (const f of scope) {
		if (f.kind === "template" || f.kind === "batch") {
			files.push(f.file);
			continue;
		}
		if (f.kind !== "parser-file") continue;
		if (parserFilesAllowed && !NATIVE_FILE.test(f.file)) {
			files.push(f.file);
			continue;
		}
		if (cli.major >= 2 && purpose !== "unpublish-files") {
			skipped.push({
				file: f.file,
				reason: "figma.connect file; CLI 2.x can't publish or preview it",
			});
			const issue: LintIssue = {
				severity: "error",
				scope: "doc",
				code: "E_PARSER_FILE_V2",
				message:
					"CLI 2.x can't publish figma.connect files; run `npx figma connect migrate`.",
				file: f.file,
				fix: "Run `npx figma connect migrate` to convert it to a template.",
			};
			if (cfg.path) issue.config = cfg.path;
			issues.push(issue);
		} else {
			skipped.push({
				file: f.file,
				reason: NATIVE_FILE.test(f.file)
					? "native Code Connect file; it needs a native parser this tool doesn't run"
					: "figma.connect file without a react or html parser configured",
			});
		}
	}
	files.sort();

	// 4. An in-process parser always: with a template-only list the CLI runs
	// none, and "html" can't start a native build even if a file changes later.
	const cliParser: "react" | "html" = reactOrHtml
		? (parser as "react" | "html")
		: "html";

	// 5. The sanitized config.
	const warnings: string[] = [];
	const notes: string[] = [];
	const projectDir = cfg.projectDir;
	const include = files.map((f) => {
		const rel =
			projectDir === "."
				? f
				: f.startsWith(`${projectDir}/`)
					? f.slice(projectDir.length + 1)
					: f;
		return escapeGlobLiteral(rel);
	});
	const cc: Record<string, unknown> = {
		include,
		exclude: ["node_modules/**"],
		parser: cliParser,
	};
	const allTemplates = files.every((f) => {
		const k = scope.find((s) => s.file === f)?.kind;
		return k === "template" || k === "batch";
	});
	const label =
		opts.label ?? cfg.effective.label ?? (allTemplates ? "Code" : undefined);
	if (label !== undefined) cc.label = label;
	else
		notes.push(
			"No label set: figma.connect files keep their parser's default label (React or Web Components).",
		);
	const source = cfg.cc;
	if (typeof source.language === "string") cc.language = source.language;

	const handled = new Set([
		"include",
		"exclude",
		"parser",
		"label",
		"language",
	]);
	const typed: Array<[string, (v: unknown) => boolean]> = [
		["documentUrlSubstitutions", isStringMap],
		["importPaths", isStringMap],
		["paths", isStringArrayMap],
		["defaultBranch", (v) => typeof v === "string"],
	];
	for (const [key, check] of typed) {
		if (source[key] === undefined) continue;
		if (check(source[key])) {
			cc[key] = source[key];
			handled.add(key);
		} else {
			warnings.push(
				`codeConnect.${key} has the wrong type, so it was left out of the config the CLI sees.`,
			);
		}
	}
	const hasParserFiles = files.some(
		(f) => scope.find((s) => s.file === f)?.kind === "parser-file",
	);
	const storyUrl = (source.storybook as { url?: unknown } | undefined)?.url;
	if (
		cli.major === 1 &&
		hasParserFiles &&
		typeof storyUrl === "string" &&
		/^https:\/\//.test(storyUrl)
	) {
		cc.storybook = { url: storyUrl };
		handled.add("storybook");
	}
	const droppedKeys = Object.keys(source)
		.filter((k) => !handled.has(k))
		.sort();

	const sanitized = { codeConnect: cc };
	const sanitizedHash = sha256Hex(canonicalJson(sanitized));

	// 6. Tell the person when their own CLI/CI would refuse this project.
	if (cli.major >= 2) {
		const issue = notTemplateOnlyIssue(cfg, cfgFiles);
		if (issue) issues.push(issue);
	}

	const projectDirAbs = opts.root
		? projectDir === "."
			? opts.root
			: nodePath.join(opts.root, ...projectDir.split("/"))
		: projectDir;

	return {
		projectDirAbs,
		files,
		sanitized,
		sanitizedHash,
		cliParser,
		skipped,
		issues,
		droppedKeys,
		warnings,
		notes,
	};
}
