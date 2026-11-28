/**
 * figma.config.json loading and the CLI-faithful effective config (spec §4.4).
 *
 * What a config *says* and what the Code Connect CLI *does* with it differ: with
 * no `parser` the CLI walks up from --dir and picks one from package.json /
 * Package.swift / build.gradle, and with no `include` it then uses that parser's
 * default globs (`**\/*.{tsx,jsx}` for React), which match ordinary source and
 * make CLI 2.x refuse the run. The static tools need the effective values to
 * index what the CLI would see and to explain those failures; the CLI wrapper
 * needs them to build its sanitized config. Mirrors `connect/project.js` in
 * @figma/code-connect 2.1.1 (`parseOrDetermineConfig`, `determineParserFromProject`,
 * `determineLabelFromProject`, `getProjectInfoFromConfig`), except that every
 * walk stops at repoRoot.
 */

import { CcError } from "./errors.js";
import type { FsDirEntry, FsPort } from "./fs-port.js";
import { createMatcher } from "./glob.js";
import { LIMITS } from "./limits.js";
import {
	fromRepoRelative,
	pathFor,
	resolveInsideRoot,
	toRepoRelative,
} from "./paths.js";
import type { DocFormat, LintIssue } from "./types.js";

export type ParserName = "react" | "html" | "swift" | "compose" | "custom";
export const PARSERS: readonly ParserName[] = [
	"react",
	"html",
	"swift",
	"compose",
	"custom",
];

export const CONFIG_FILE_NAME = "figma.config.json";

/** CLI `DEFAULT_INCLUDE_GLOBS_BY_PARSER` (custom has none: the CLI exits). */
export const DEFAULT_INCLUDE_GLOBS_BY_PARSER: Readonly<
	Record<ParserName, readonly string[] | null>
> = {
	react: ["**/*.{tsx,jsx}"],
	html: ["**/*.{ts,js}"],
	swift: ["**/*.swift"],
	compose: ["**/*.kt"],
	custom: null,
};

/** CLI `DEFAULT_PARSERLESS_INCLUDE_GLOBS`. */
export const DEFAULT_PARSERLESS_INCLUDE_GLOBS: readonly string[] = [
	"**/*.figma.ts",
	"**/*.figma.js",
	"**/*.figma.template.ts",
	"**/*.figma.template.js",
	"**/*.figma.batch.json",
];

const DEFAULT_EXCLUDE_BY_PARSER: Readonly<
	Record<ParserName, readonly string[]>
> = {
	react: ["node_modules/**"],
	html: ["node_modules/**"],
	swift: ["**/__test__/**"],
	compose: [],
	custom: [],
};
const DEFAULT_PARSERLESS_EXCLUDE: readonly string[] = ["node_modules/**"];

/** CLI `SyntaxHighlightLanguage`. */
export const SYNTAX_LANGUAGES: readonly string[] = [
	"typescript",
	"cpp",
	"ruby",
	"css",
	"javascript",
	"html",
	"json",
	"graphql",
	"python",
	"go",
	"sql",
	"swift",
	"kotlin",
	"rust",
	"bash",
	"xml",
	"plaintext",
	"jsx",
	"tsx",
	"dart",
];

const LABEL_LANGUAGE: Readonly<Record<string, string>> = {
	React: "jsx",
	Storybook: "typescript",
	SwiftUI: "swift",
	Compose: "kotlin",
	"Web Components": "html",
	HTML: "html",
	Vue: "html",
	Angular: "html",
	Code: "plaintext",
};

/** CLI `getInferredLanguageForRaw`: the snippet language for a template label. */
export function inferLanguageForLabel(label: string): string {
	return LABEL_LANGUAGE[label] ?? "plaintext";
}

export interface CcConfig {
	include?: string[];
	exclude?: string[];
	label?: string;
	language?: string;
	parser?: string;
	parserCommand?: string;
	importPaths?: Record<string, string>;
	paths?: Record<string, string[]>;
	documentUrlSubstitutions?: Record<string, string>;
	apiUrl?: string;
	defaultBranch?: string;
	storybook?: { url?: string };
	[k: string]: unknown;
}

export interface EffectiveConfig {
	parser: ParserName | null;
	parserSource: "config" | "detected" | "none";
	/** null = the CLI would exit (custom parser without include). */
	include: string[] | null;
	includeSource: "config" | "parser-default" | "parserless-default";
	exclude: string[];
	/** null = left to per-format defaults. */
	label: string | null;
	labelSource: "config" | "detected" | "default";
	language?: string;
}

export interface LoadedConfig {
	/** Repo-relative; null when there is no config file. */
	path: string | null;
	/** Repo-relative ("." = root). The CLI's --dir. */
	projectDir: string;
	/** As written ({} when absent). */
	cc: CcConfig;
	/** codeConnect.react or codeConnect.swift present (the old per-language shape). */
	legacy: boolean;
	effective: EffectiveConfig;
	/** String→string documentUrlSubstitutions (reported because they change which file you publish to). */
	urlSubstitutions?: Record<string, string>;
	/** Config-scope issues. */
	issues: LintIssue[];
}

const LEGACY_TEXT =
	"Old config shape (codeConnect.react / codeConnect.swift). The CLI asks to rewrite it interactively; move those keys up into codeConnect and add parser.";

/** The label a doc gets when the config sets none (spec §4.4). */
export function defaultLabelForFormat(format: DocFormat): string {
	switch (format) {
		case "react-parser":
			return "React";
		case "html-parser":
			return "Web Components";
		case "swift":
			return "SwiftUI";
		case "compose":
			return "Compose";
		default:
			return "Code";
	}
}

export function effectiveDocLabel(
	cfg: LoadedConfig,
	format: DocFormat,
): string {
	return cfg.effective.label ?? defaultLabelForFormat(format);
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
	return !!v && typeof v === "object" && !Array.isArray(v);
}

function stringArray(
	v: unknown,
	field: string,
	max: number,
): string[] | undefined {
	if (v === undefined) return undefined;
	if (!Array.isArray(v) || v.some((x) => typeof x !== "string")) {
		throw new CcError(
			"CC_CONFIG_INVALID",
			`codeConnect.${field} must be an array of strings.`,
		);
	}
	if (v.length > max) {
		throw new CcError(
			"CC_INPUT_TOO_LARGE",
			`codeConnect.${field} is limited to ${max} patterns.`,
		);
	}
	for (const s of v as string[]) {
		if (s.length > LIMITS.globPatternChars) {
			throw new CcError(
				"CC_INPUT_TOO_LARGE",
				`codeConnect.${field} patterns are limited to ${LIMITS.globPatternChars} characters.`,
			);
		}
	}
	return v as string[];
}

function packageJsonContains(
	pkg: Record<string, unknown>,
	dep: string,
): boolean {
	for (const key of ["dependencies", "peerDependencies", "devDependencies"]) {
		const deps = pkg[key];
		// The CLI tests truthiness of the version string, so "" doesn't count.
		if (isPlainObject(deps) && deps[dep]) return true;
	}
	return false;
}

/** Folders from `startAbs` up to `rootAbs` inclusive — never above root. */
function* ancestorsWithinRoot(
	fs: FsPort,
	rootAbs: string,
	startAbs: string,
): Generator<string> {
	const p = pathFor(fs);
	let cur = startAbs;
	for (;;) {
		yield cur;
		if (cur === rootAbs) return;
		const parent = p.dirname(cur);
		if (parent === cur || p.relative(rootAbs, parent).startsWith("..")) return;
		cur = parent;
	}
}

async function readPackageJson(
	fs: FsPort,
	dir: string,
): Promise<{ pkg?: Record<string, unknown>; exists: boolean; error?: string }> {
	const p = pathFor(fs);
	const file = p.join(dir, "package.json");
	const st = await fs.lstat(file);
	if (!st) return { exists: false };
	if (!st.isFile)
		return { exists: true, error: "package.json isn't a regular file" };
	let text: string;
	try {
		text = await fs.readText(file, LIMITS.packageJsonBytes);
	} catch (e) {
		return { exists: true, error: e instanceof CcError ? e.message : "it can't be read" };
	}
	try {
		const parsed: unknown = JSON.parse(text);
		if (!isPlainObject(parsed))
			return { exists: true, error: "package.json isn't a JSON object" };
		return { exists: true, pkg: parsed };
	} catch (e) {
		return { exists: true, error: `it isn't valid JSON (${jsonErrorWhere(e, text)})` };
	}
}

/**
 * Where a JSON.parse error is, without its message: V8 quotes up to ~20
 * characters of the input there, and the file may be any file under repoRoot
 * (configPath, configs[]), so the message could leak part of a secret.
 */
export function jsonErrorWhere(e: unknown, text: string): string {
	const msg = e instanceof Error ? e.message : "";
	const pos = msg.match(/at position (\d+)/);
	if (pos) {
		const at = Math.min(Number(pos[1]), text.length);
		const before = text.slice(0, at);
		const line = before.split("\n").length;
		const column = at - before.lastIndexOf("\n");
		return `line ${line}, column ${column}`;
	}
	if (/unexpected end/i.test(msg)) return "unexpected end of input";
	return "unexpected character";
}

/**
 * Mirror `determineParserFromProject`, bounded by repoRoot: the first folder
 * (walking up) with a package.json decides react/html; otherwise *.xcodeproj or
 * Package.swift → swift, build.gradle(.kts) → compose.
 */
export async function detectParser(
	fs: FsPort,
	rootAbs: string,
	projectDirAbs: string,
): Promise<{ parser: ParserName | null; dir?: string; warning?: string }> {
	for (const dir of ancestorsWithinRoot(fs, rootAbs, projectDirAbs)) {
		const pj = await readPackageJson(fs, dir);
		if (pj.exists) {
			if (!pj.pkg) {
				return {
					parser: null,
					dir,
					warning: `${toRepoRelative(rootAbs, dir, pathFor(fs))}/package.json can't be read (${pj.error}); the CLI would fail on it too.`,
				};
			}
			return {
				parser: packageJsonContains(pj.pkg, "react") ? "react" : "html",
				dir,
			};
		}
		let names: string[] = [];
		try {
			names = (await fs.readdir(dir)).map((e) => e.name);
		} catch {
			names = [];
		}
		// glob's "*" doesn't match dot-names, so ".x.xcodeproj" doesn't count.
		if (
			names.some(
				(n) =>
					n === "Package.swift" ||
					(!n.startsWith(".") && n.endsWith(".xcodeproj")),
			)
		) {
			return { parser: "swift", dir };
		}
		if (names.includes("build.gradle.kts") || names.includes("build.gradle")) {
			return { parser: "compose", dir };
		}
	}
	return { parser: null };
}

/**
 * Mirror `determineLabelFromProject` within root: every package.json walking up
 * is checked for a dependency literally named "angular" (→ Angular) or "vue"
 * (→ Vue); the first hit wins.
 */
export async function detectLabel(
	fs: FsPort,
	rootAbs: string,
	projectDirAbs: string,
): Promise<{ label: string | null; dir?: string }> {
	for (const dir of ancestorsWithinRoot(fs, rootAbs, projectDirAbs)) {
		const pj = await readPackageJson(fs, dir);
		if (!pj.pkg) continue;
		if (packageJsonContains(pj.pkg, "angular"))
			return { label: "Angular", dir };
		if (packageJsonContains(pj.pkg, "vue")) return { label: "Vue", dir };
	}
	return { label: null };
}

function configIssue(
	severity: LintIssue["severity"],
	code: string,
	message: string,
	config: string | null,
	fix?: string,
): LintIssue {
	const issue: LintIssue = { severity, scope: "config", code, message };
	if (config) issue.config = config;
	if (fix) issue.fix = fix;
	return issue;
}

/**
 * Load the config for one Code Connect project and compute what the CLI would
 * effectively use. `projectDir` is repo-relative or absolute (inside root);
 * `configPath` overrides `<projectDir>/figma.config.json`.
 */
export async function loadConfig(
	fs: FsPort,
	root: string,
	projectDir: string,
	configPath?: string,
): Promise<LoadedConfig> {
	const p = pathFor(fs);
	const projectAbs = await resolveInsideRoot(fs, root, projectDir || ".", {
		mustExist: true,
		field: "project",
	});
	const projectStat = await fs.lstat(projectAbs);
	if (!projectStat?.isDirectory) {
		throw new CcError(
			"CC_ROOT_INVALID",
			"project must be a folder inside repoRoot.",
		);
	}
	const projectRel = toRepoRelative(root, projectAbs, p);

	let configAbs: string | null;
	if (configPath) {
		configAbs = await resolveInsideRoot(fs, root, configPath, {
			mustExist: true,
			field: "configPath",
		});
	} else {
		const candidate = await resolveInsideRoot(
			fs,
			root,
			p.join(projectAbs, CONFIG_FILE_NAME),
			{
				mustExist: false,
				field: "configPath",
			},
		);
		const st = await fs.lstat(candidate);
		configAbs = st?.isFile ? candidate : null;
	}
	const configRel = configAbs ? toRepoRelative(root, configAbs, p) : null;

	let cc: CcConfig = {};
	if (configAbs) {
		let parsed: unknown;
		let text: string;
		try {
			text = await fs.readText(configAbs, LIMITS.configBytes);
		} catch (e) {
			if (e instanceof CcError) throw e;
			throw new CcError("CC_CONFIG_INVALID", `${configRel} can't be read.`);
		}
		try {
			parsed = JSON.parse(text);
		} catch (e) {
			throw new CcError(
				"CC_CONFIG_INVALID",
				`${configRel} isn't valid JSON: ${jsonErrorWhere(e, text)}.`,
			);
		}
		if (!isPlainObject(parsed)) {
			throw new CcError(
				"CC_CONFIG_INVALID",
				`${configRel} must contain a JSON object.`,
			);
		}
		if (parsed.codeConnect !== undefined) {
			if (!isPlainObject(parsed.codeConnect)) {
				throw new CcError(
					"CC_CONFIG_INVALID",
					`${configRel}: codeConnect must be an object.`,
				);
			}
			cc = parsed.codeConnect as CcConfig;
		}
	}

	const issues: LintIssue[] = [];
	const include = stringArray(
		cc.include,
		"include",
		LIMITS.globIncludePatterns,
	);
	const exclude = stringArray(
		cc.exclude,
		"exclude",
		LIMITS.globExcludePatterns,
	);
	if (cc.label !== undefined && typeof cc.label !== "string") {
		throw new CcError(
			"CC_CONFIG_INVALID",
			"codeConnect.label must be a string.",
		);
	}
	if (
		cc.language !== undefined &&
		(typeof cc.language !== "string" || !SYNTAX_LANGUAGES.includes(cc.language))
	) {
		throw new CcError(
			"CC_CONFIG_INVALID",
			`Invalid language "${String(cc.language).slice(0, 40)}" in figma.config.json. Valid values are: ${SYNTAX_LANGUAGES.join(", ")}`,
		);
	}
	if (
		cc.parser !== undefined &&
		(typeof cc.parser !== "string" ||
			!PARSERS.includes(cc.parser as ParserName))
	) {
		throw new CcError(
			"CC_CONFIG_INVALID",
			`codeConnect.parser "${String(cc.parser).slice(0, 40)}" isn't one of ${PARSERS.join(", ")}.`,
		);
	}

	// The CLI's checkForLegacyConfig tests truthiness, not shape, so any truthy
	// `react` / `swift` value triggers its interactive rewrite prompt.
	const legacyReact = !!cc.react;
	const legacySwift = !!cc.swift;
	const legacy = legacyReact || legacySwift;
	if (legacy)
		issues.push(
			configIssue("warning", "W_CONFIG_LEGACY", LEGACY_TEXT, configRel),
		);

	// Parser: explicit → the parser the CLI's migration would write → detection.
	let parser: ParserName | null = null;
	let parserSource: EffectiveConfig["parserSource"] = "none";
	if (cc.parser) {
		parser = cc.parser as ParserName;
		parserSource = "config";
	} else if (legacy && legacyReact !== legacySwift) {
		const nested = legacyReact ? cc.react : cc.swift;
		const nestedParser =
			isPlainObject(nested) &&
			typeof nested.parser === "string" &&
			PARSERS.includes(nested.parser as ParserName)
				? (nested.parser as ParserName)
				: null;
		parser = nestedParser ?? (legacyReact ? "react" : "swift");
		parserSource = "config";
	} else {
		const det = await detectParser(fs, root, projectAbs);
		if (det.warning)
			issues.push(
				configIssue(
					"warning",
					"W_PACKAGE_JSON_INVALID",
					det.warning,
					configRel,
				),
			);
		if (det.parser) {
			parser = det.parser;
			parserSource = "detected";
		}
	}

	let label: string | null = null;
	let labelSource: EffectiveConfig["labelSource"] = "default";
	if (typeof cc.label === "string" && cc.label.length > 0) {
		label = cc.label;
		labelSource = "config";
	} else {
		const det = await detectLabel(fs, root, projectAbs);
		if (det.label) {
			label = det.label;
			labelSource = "detected";
		}
	}

	let effInclude: string[] | null;
	let includeSource: EffectiveConfig["includeSource"];
	if (include) {
		effInclude = [...include];
		includeSource = "config";
	} else if (parser) {
		const d = DEFAULT_INCLUDE_GLOBS_BY_PARSER[parser];
		effInclude = d ? [...d] : null;
		includeSource = "parser-default";
	} else {
		effInclude = [...DEFAULT_PARSERLESS_INCLUDE_GLOBS];
		includeSource = "parserless-default";
	}
	if (parser === "custom" && (!effInclude || effInclude.length === 0)) {
		effInclude = null;
		issues.push(
			configIssue(
				"error",
				"E_CONFIG_CUSTOM_NO_INCLUDE",
				'parser is "custom" but codeConnect.include is missing or empty, so the CLI exits ("Include globs must specified").',
				configRel,
				"Set codeConnect.include to your Code Connect files.",
			),
		);
	}
	const effExclude = [
		...(exclude ?? []),
		...(parser
			? DEFAULT_EXCLUDE_BY_PARSER[parser]
			: DEFAULT_PARSERLESS_EXCLUDE),
	];

	if (!include) {
		const shown = effInclude ? JSON.stringify(effInclude) : "no include globs";
		const why = parser
			? `because ${parserSource === "detected" ? "it detected" : "the config sets"} parser '${parser}'`
			: "because no parser applies (the template defaults)";
		issues.push(
			configIssue(
				"warning",
				"W_CONFIG_NO_INCLUDE",
				`No codeConnect.include. The CLI uses ${shown} here ${why}; set include to your template files, e.g. ["src/**/*.figma.ts"].`,
				configRel,
				'Add "include": ["src/**/*.figma.ts"] (adjusted to where your templates live) under codeConnect.',
			),
		);
	}

	// Validate globs now so unsupported syntax is reported once per config.
	if (effInclude) {
		const matcher = createMatcher(effInclude, effExclude);
		for (const u of matcher.unsupported) {
			issues.push(
				configIssue(
					"warning",
					"W_GLOB_UNSUPPORTED",
					`Unsupported glob syntax (${u}); it's matched literally here, so the static index may differ from the CLI.`,
					configRel,
				),
			);
		}
	}

	let urlSubstitutions: Record<string, string> | undefined;
	if (isPlainObject(cc.documentUrlSubstitutions)) {
		const entries = Object.entries(cc.documentUrlSubstitutions).filter(
			(e): e is [string, string] => typeof e[1] === "string",
		);
		if (entries.length > 0) urlSubstitutions = Object.fromEntries(entries);
	}

	const effective: EffectiveConfig = {
		parser,
		parserSource,
		include: effInclude,
		includeSource,
		exclude: effExclude,
		label,
		labelSource,
	};
	if (typeof cc.language === "string") effective.language = cc.language;

	const loaded: LoadedConfig = {
		path: configRel,
		projectDir: projectRel,
		cc,
		legacy,
		effective,
		issues,
	};
	if (urlSubstitutions) loaded.urlSubstitutions = urlSubstitutions;
	return loaded;
}

const SAFE_API_URL = /^https:\/\/api\.figma\.com\/v1\/?$/;

/**
 * Refuse configs whose `apiUrl` would send the token to another host (H4).
 * Accepts the config object or a LoadedConfig.
 */
export function assertApiUrlSafe(cfg: LoadedConfig | CcConfig): void {
	const cc: CcConfig =
		"effective" in cfg && "cc" in cfg
			? (cfg as LoadedConfig).cc
			: (cfg as CcConfig);
	const apiUrl = cc.apiUrl;
	if (apiUrl === undefined) return;
	if (typeof apiUrl === "string" && SAFE_API_URL.test(apiUrl)) return;
	let origin = typeof apiUrl === "string" ? apiUrl : JSON.stringify(apiUrl);
	try {
		origin = new URL(String(apiUrl)).origin;
	} catch {
		// Not a URL; show (a bounded slice of) what was written.
	}
	throw new CcError(
		"CC_CONFIG_UNSAFE",
		`figma.config.json sets codeConnect.apiUrl to ${String(origin).slice(0, 120)}. The Code Connect CLI would send your Figma token there, so this tool won't run it. Remove apiUrl, or run the CLI yourself if that host is intended.`,
	);
}

/**
 * Find figma.config.json files under root with the same skips and caps as the
 * index walk: never follows symlinks, skips node_modules, .git and dot-folders,
 * depth ≤ LIMITS.walkDepth, ≤ LIMITS.walkEntries entries. Shallow configs first.
 */
export async function discoverConfigs(
	fs: FsPort,
	root: string,
	opts: { max?: number } = {},
): Promise<{ paths: string[]; truncated: boolean }> {
	const p = pathFor(fs);
	const max = Math.min(
		opts.max ?? LIMITS.configsIndexed,
		LIMITS.configsIndexed,
	);
	const found: string[] = [];
	let truncated = false;
	let visited = 0;
	const queue: Array<{ abs: string; depth: number }> = [
		{ abs: root, depth: 0 },
	];
	while (queue.length > 0) {
		const { abs, depth } = queue.shift() as { abs: string; depth: number };
		let entries: FsDirEntry[];
		try {
			entries = await fs.readdir(abs);
		} catch {
			continue;
		}
		entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
		for (const e of entries) {
			if (++visited > LIMITS.walkEntries) {
				return { paths: found, truncated: true };
			}
			if (e.type === "file" && e.name === CONFIG_FILE_NAME) {
				if (found.length >= max) {
					truncated = true;
					continue;
				}
				found.push(toRepoRelative(root, p.join(abs, e.name), p));
			} else if (e.type === "dir") {
				if (
					e.name === "node_modules" ||
					e.name === ".git" ||
					e.name.startsWith(".")
				)
					continue;
				if (depth + 1 > LIMITS.walkDepth) {
					truncated = true;
					continue;
				}
				queue.push({ abs: p.join(abs, e.name), depth: depth + 1 });
			}
		}
	}
	return { paths: found, truncated };
}

/**
 * Configs to index: "auto" discovers them (falling back to defaults at the root
 * when there are none), or a list of repo-relative figma.config.json paths. Each
 * config's project folder is the folder that contains it.
 */
export async function loadConfigs(
	fs: FsPort,
	root: string,
	configs: "auto" | readonly string[] = "auto",
): Promise<{ configs: LoadedConfig[]; truncated: boolean }> {
	const p = pathFor(fs);
	let paths: string[];
	let truncated = false;
	if (configs === "auto") {
		const found = await discoverConfigs(fs, root);
		paths = found.paths;
		truncated = found.truncated;
		if (paths.length === 0)
			return { configs: [await loadConfig(fs, root, ".")], truncated };
	} else {
		if (configs.length > LIMITS.configsIndexed) {
			throw new CcError(
				"CC_INPUT_TOO_LARGE",
				`At most ${LIMITS.configsIndexed} configs can be indexed.`,
			);
		}
		paths = [...configs];
	}
	const loaded: LoadedConfig[] = [];
	for (const rel of paths) {
		const abs = await resolveInsideRoot(fs, root, rel, {
			mustExist: true,
			field: "configs",
		});
		const projectRel = toRepoRelative(root, p.dirname(abs), p);
		loaded.push(
			await loadConfig(fs, root, projectRel, toRepoRelative(root, abs, p)),
		);
	}
	return { configs: loaded, truncated };
}

/** Absolute project folder of a loaded config. */
export function projectDirAbs(
	fs: FsPort,
	root: string,
	cfg: LoadedConfig,
): string {
	return fromRepoRelative(root, cfg.projectDir, pathFor(fs));
}
