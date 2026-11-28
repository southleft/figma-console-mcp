/**
 * figma_generate_code_connect (spec §6.1): Figma component × code component →
 * a Code Connect file, with a per-property report of how it was mapped.
 *
 * Pipeline per call: workspace (repo or inline files) → configs and the static
 * index → Figma contexts for every target in one batch → per target: code
 * model, mapping plan, format, output path, template id, import line,
 * `// source=` → emit → self-check → optional write. A target that fails is
 * reported with its own error; the other targets still run.
 *
 * Never runs the repo's Code Connect CLI (D2): the CLI is only located, to pick
 * the format and the types reference. The only processes this can start are
 * the read-only git commands of source-url.ts.
 */

import * as nodePath from "node:path";
import { type ComponentDecisions, decisionsFromContracts } from "../adherence/props-parity.js";
import { locateCli } from "./cli-locate.js";
import {
	cemCodeModel,
	discoverCodeComponent,
	figmaBaseName,
	importStatement,
	litWrapperTarget,
	reactCodeModel,
	resolveImportFrom,
	withLitWrapperProps,
} from "./code-model.js";
import { defaultLabelForFormat, inferLanguageForLabel, type LoadedConfig, loadConfig } from "./config.js";
import { emitReactParser } from "./emit-react-parser.js";
import { defaultOutputPath, defaultTemplateLanguage, emitTemplate, templateIdFor, typesReferenceFor } from "./emit-template.js";
import { CcError, type CcErrorCode, toErrorPayload } from "./errors.js";
import {
	bridgeKeyLookup,
	type BridgeConnector,
	type CcFigmaApi,
	type ContextTargetResult,
	getFigmaContext,
} from "./figma-context.js";
import { applyDocumentUrlSubstitutions, buildFigmaNodeUrl } from "./figma-url.js";
import { createMatcher } from "./glob.js";
import { LIMITS } from "./limits.js";
import { type MappingOptions, type MappingPlan, mappingReport, type PropOverride, planMapping } from "./mapping.js";
import { norm } from "./parity-helpers.js";
import { fromRepoRelative, pathFor, resolveInsideRoot, resolveProject, toRepoRelative, writeFileInsideRoot } from "./paths.js";
import { type MainRef, resolveLibraryLocations } from "./resolve-library.js";
import { type CodeConnectIndex, parseCodeConnectSource } from "./scan.js";
import { selfCheckTemplate } from "./self-check.js";
import { resolveSourceUrl } from "./source-url.js";
import {
	buildIndex,
	CLOUD_GENERATE_HINT,
	type CodeConnectToolDeps,
	jsonBytes,
	openPorts,
	pickSource,
	type Ports,
	throwIfAborted,
} from "./tool-env.js";
import type {
	Approximation,
	CliInfo,
	CodeModel,
	FigmaComponentContext,
	FigmaDescendant,
	FigmaPropType,
	InlineFile,
	LintIssue,
} from "./types.js";

// ---------------------------------------------------------------------------
// Arguments and result shapes (spec §6.1, §6.1.4)
// ---------------------------------------------------------------------------

export interface GenerateTarget {
	nodeId?: string;
	figmaUrl?: string;
	codeComponent?: { path?: string; exportName?: string; importFrom?: string; tagName?: string };
	propMap?: PropOverride[];
	outputPath?: string;
}

export interface GenerateArgs {
	targets: GenerateTarget[];
	repoRoot?: string;
	project?: string;
	configPath?: string;
	configs?: "auto" | string[];
	files?: InlineFile[];
	format?: "auto" | "template" | "react-parser";
	framework?: "auto" | "react" | "web-components" | "other";
	language?: "ts" | "js";
	label?: string;
	sourceUrl?: "auto" | "repo" | "relative";
	repoUrl?: string;
	defaultBranch?: string;
	typesReference?: "auto" | "never";
	write?: boolean;
	overwrite?: boolean;
	omitDefaultValues?: boolean;
	nestedInstances?: "connected" | "exposed" | "none";
	manifestPath?: string;
	manifestJson?: string;
	contractsDir?: string;
	codeSource?: string;
	codeSourcePath?: string;
	fileKey?: string;
	includeContext?: boolean;
}

interface FigmaSummary {
	name: string;
	nodeId: string;
	type: FigmaComponentContext["type"];
	key: string;
	fileKey: string | null;
	url: string;
	publishStatus: FigmaComponentContext["publishStatus"];
	resolvedFrom: FigmaComponentContext["resolvedFrom"];
	remote: boolean;
	properties?: Array<{ name: string; type: FigmaPropType; options?: string[]; default: string | boolean; drives?: string[] }>;
	descendants?: FigmaDescendant[];
	descendantsTruncated?: boolean;
	partial?: string;
}

interface CodeSummary {
	found: boolean;
	framework?: CodeModel["framework"];
	path?: string;
	exportName?: string;
	tagName?: string;
	importFrom?: string;
	importSource?: NonNullable<CodeModel["importSource"]>;
	confidence?: CodeModel["confidence"];
	discoveredBy?: CodeModel["discoveredBy"];
	nativeElement?: string;
	props?: Array<{ name: string; kind: string; values?: string[]; default?: string | number | boolean }>;
	candidates?: Array<{ path: string; name: string; matchedBy: string }>;
}

interface FileResult {
	path: string;
	format: "template" | "react-parser";
	language?: "ts" | "js";
	templateId?: string;
	source?: { value: string; form: "repo" | "relative" };
	content: string;
	written: boolean;
	existed: boolean;
	existingMatches?: boolean;
}

export interface GenerateTargetResult {
	target: { nodeId?: string; figmaUrl?: string };
	status: "generated" | "skeleton" | "error";
	error?: { code: string; message: string; hint?: string };
	figma?: FigmaSummary;
	code?: CodeSummary;
	file?: FileResult;
	mapping?: ReturnType<typeof mappingReport>;
	unmatched?: { figmaProperties: MappingPlan["unmatchedFigma"]; codeProps: MappingPlan["unmatchedCode"] };
	nestedInstances?: MappingPlan["nested"];
	selfCheck?: { approximations: Approximation[]; problems?: string[] };
	warnings: string[];
}

export interface GenerateResponse {
	results: GenerateTargetResult[];
	config: {
		path: string | null;
		project: string;
		label: string;
		parser: string | null;
		urlSubstitutions?: Record<string, string>;
		suggested?: { codeConnect: { include: string[]; label: string; language?: string } };
		issues: LintIssue[];
	};
	cli: { found: boolean; version?: string; path?: string; supportsTemplates?: boolean };
	summary: { generated: number; skeleton: number; errors: number; written: number };
	notes?: string[];
	truncated?: boolean;
	next: string;
}

const posix = nodePath.posix;
const TEMPLATE_EXT = /\.figma\.(ts|js)$/;
const PARSER_EXT = /\.figma\.(tsx|jsx)$/;

/** Per-target failure: reported on that target, the rest of the call continues. */
class TargetError extends CcError {}

function targetError(code: CcErrorCode, message: string, hint?: string): TargetError {
	return new TargetError(code, message, hint);
}

// ---------------------------------------------------------------------------
// Entry point
// ---------------------------------------------------------------------------

interface Shared {
	deps: CodeConnectToolDeps;
	args: GenerateArgs;
	ports: Ports;
	cfg: LoadedConfig;
	projectRel: string;
	projectAbs: string;
	index: CodeConnectIndex;
	cli: CliInfo | null;
	decisions: Map<string, ComponentDecisions> | null;
	taken: Set<string>;
	usedPaths: Set<string>;
	/** Include globs (relative to the project) covering the generated files, for config.suggested. */
	suggestedGlobs: Set<string>;
	signal?: AbortSignal;
}

export async function runGenerate(deps: CodeConnectToolDeps, args: GenerateArgs, signal?: AbortSignal): Promise<GenerateResponse> {
	const notes: string[] = [];
	if (args.targets.length < 1 || args.targets.length > LIMITS.generateTargets) {
		throw new CcError("CC_INPUT_TOO_LARGE", `Pass 1 to ${LIMITS.generateTargets} targets.`);
	}
	if (deps.isRemoteMode) {
		const localOnly = (["write", "repoRoot", "project", "manifestPath", "contractsDir"] as const).filter(
			(k) => args[k] !== undefined && args[k] !== false,
		);
		if (localOnly.length) {
			throw new CcError(
				"CC_LOCAL_ONLY",
				`${localOnly.join(", ")} ${localOnly.length === 1 ? "works" : "work"} in Local Mode only. Pass codeSource / manifestJson / files; content is returned for your client to write.`,
			);
		}
	}
	if (args.codeSource !== undefined && args.targets.length !== 1) {
		throw new CcError("CC_INPUT_TOO_LARGE", "codeSource describes one component, so pass exactly one target with it.");
	}
	if (args.codeSourcePath !== undefined && args.codeSource === undefined) {
		notes.push("codeSourcePath was ignored because codeSource wasn't given.");
	}

	let source = pickSource(deps, args, notes);
	if (source.kind === "none") {
		if (args.codeSource === undefined) {
			if (deps.isRemoteMode) {
				throw new CcError(
					"CC_DOCS_REQUIRED",
					"Pass codeSource (the code component's source, one target) or files that include it (codeComponent.path names it). Content is returned; nothing is written.",
					CLOUD_GENERATE_HINT,
				);
			}
			throw new CcError("CC_ROOT_REQUIRED", "repoRoot is required to find and read the code component and to write files.");
		}
		source = { kind: "inline", files: [] };
	}
	if (source.kind === "inline") {
		if (args.write) {
			throw new CcError(
				deps.isRemoteMode ? "CC_LOCAL_ONLY" : "CC_ROOT_REQUIRED",
				deps.isRemoteMode
					? "write works in Local Mode only; content is returned for your client to write."
					: "write needs repoRoot: files passed inline are never written.",
			);
		}
		for (const k of ["project", "contractsDir"] as const) {
			if (args[k] !== undefined) throw new CcError("CC_ROOT_REQUIRED", `${k} needs repoRoot.`);
		}
	}

	const ports = await openPorts(deps, source);
	const p = pathFor(ports.fs);
	const projectAbs = ports.mode === "repo" ? await resolveProject(ports.fs, ports.root, args.project) : ports.root;
	const projectRel = toRepoRelative(ports.root, projectAbs, p);
	const cfg = await loadConfig(ports.fs, ports.root, projectRel, args.configPath);
	const { index, configsTruncated } = await buildIndex(ports, args.configs ?? "auto", cfg);
	if (configsTruncated) notes.push(`Only the first ${LIMITS.configsIndexed} figma.config.json files were indexed.`);
	if (index.truncated) notes.push("The repo walk hit a size cap; some Code Connect files weren't indexed.");

	let cli: CliInfo | null = null;
	if (ports.mode === "repo") {
		try {
			cli = await locateCli(ports.fs, projectAbs, ports.root);
		} catch (e) {
			if (!(e instanceof CcError)) throw e;
			if (e.code !== "CC_CLI_NOT_FOUND") notes.push(e.message);
		}
	}
	const decisions = args.contractsDir ? await loadDecisions(ports, args.contractsDir, notes) : null;
	throwIfAborted(signal);

	const docFileKeys = new Set(index.docs.map((d) => d.fileKey).filter((k): k is string => !!k));
	const { results: contexts } = await getFigmaContext(deps, {
		targets: args.targets.map((t) => ({ ...(t.nodeId ? { nodeId: t.nodeId } : {}), ...(t.figmaUrl ? { figmaUrl: t.figmaUrl } : {}) })),
		...(args.fileKey ? { fileKey: args.fileKey } : {}),
		wantPublishStatus: true,
		signal,
		docFileKeys,
	});
	const nestedLocs = await resolveNestedLocations(deps, args, contexts, index, docFileKeys, signal);

	const shared: Shared = {
		deps,
		args,
		ports,
		cfg,
		projectRel,
		projectAbs,
		index,
		cli,
		decisions,
		taken: new Set(),
		usedPaths: new Set(),
		suggestedGlobs: new Set(),
		signal,
	};
	const results: GenerateTargetResult[] = [];
	for (let i = 0; i < args.targets.length; i++) {
		throwIfAborted(signal);
		const t = args.targets[i];
		const out: GenerateTargetResult = {
			target: { ...(t.nodeId ? { nodeId: t.nodeId } : {}), ...(t.figmaUrl ? { figmaUrl: t.figmaUrl } : {}) },
			status: "error",
			warnings: [],
		};
		try {
			await generateOne(shared, t, contexts[i], nestedLocs, out);
		} catch (e) {
			if (e instanceof CcError && !(e instanceof TargetError) && !PER_TARGET.has(e.code)) throw e;
			out.status = "error";
			const payload = toErrorPayload(e);
			out.error = { code: payload.code, message: payload.error, ...(payload.hint ? { hint: payload.hint } : {}) };
			// Nothing a failed target produced may be mistaken for output to save.
			delete out.file;
		}
		results.push(out);
	}

	const label = args.label ?? cfg.effective.label ?? defaultLabel(results, args);
	const response: GenerateResponse = {
		results,
		config: {
			path: cfg.path,
			project: projectRel,
			label,
			parser: cfg.effective.parser,
			...(cfg.urlSubstitutions ? { urlSubstitutions: cfg.urlSubstitutions } : {}),
			issues: cfg.issues,
		},
		cli: cli ? { found: true, version: cli.version, path: cli.packageRel, supportsTemplates: cli.supportsTemplates } : { found: false },
		summary: {
			generated: results.filter((r) => r.status === "generated").length,
			skeleton: results.filter((r) => r.status === "skeleton").length,
			errors: results.filter((r) => r.status === "error").length,
			written: results.filter((r) => r.file?.written).length,
		},
		next: nextText(results, ports.mode, { write: args.write === true, remote: deps.isRemoteMode }),
	};
	if (cfg.cc.include === undefined && shared.suggestedGlobs.size) {
		response.config.suggested = {
			codeConnect: {
				include: [...shared.suggestedGlobs].sort(),
				label,
				...(typeof cfg.cc.language === "string" ? { language: cfg.cc.language } : {}),
			},
		};
	}
	hoistSharedWarnings(results, notes);
	if (notes.length) response.notes = notes;
	return trimGenerate(response);
}

/**
 * A warning that more than one target got (no git remote, no CLI types…) is
 * about the call, not the component: say it once in notes instead.
 */
function hoistSharedWarnings(results: GenerateTargetResult[], notes: string[]): void {
	if (results.length < 2) return;
	const counts = new Map<string, number>();
	for (const r of results) for (const w of new Set(r.warnings)) counts.set(w, (counts.get(w) ?? 0) + 1);
	const shared = new Set([...counts].filter(([, n]) => n > 1).map(([w]) => w));
	if (!shared.size) return;
	for (const r of results) r.warnings = r.warnings.filter((w) => !shared.has(w));
	for (const w of shared) if (!notes.includes(w)) notes.push(w);
}

/** Codes that belong to one target even when a shared helper throws them. */
const PER_TARGET: ReadonlySet<CcErrorCode> = new Set([
	"CC_UNSAFE_NAME",
	"CC_PATH_OUTSIDE_ROOT",
	"CC_PATH_NOT_FOUND",
	"CC_PATH_SYMLINK",
	"CC_PATH_NOT_CODE_CONNECT",
	"CC_PATH_CONFLICT",
	"CC_FORMAT_UNSUPPORTED",
	"CC_SELF_CHECK_FAILED",
	"CC_NODE_NOT_FOUND",
	"CC_NODE_NOT_COMPONENT",
	"CC_REMOTE_UNRESOLVED",
	"CC_INPUT_TOO_LARGE",
	"CC_SCRIPT_ERROR",
]);

function defaultLabel(results: GenerateTargetResult[], args: GenerateArgs): string {
	const fw = results.find((r) => r.code?.framework)?.code?.framework ?? (args.framework === "auto" ? undefined : args.framework);
	return frameworkLabel(fw);
}

function frameworkLabel(fw: string | undefined): string {
	return fw === "react" ? "React" : fw === "web-components" ? "Web Components" : "Code";
}

function nextText(results: GenerateTargetResult[], mode: "repo" | "inline", opts: { write: boolean; remote: boolean }): string {
	const parts: string[] = [];
	const generated = results.filter((r) => r.status === "generated");
	if (generated.some((r) => r.unmatched?.figmaProperties.length || r.unmatched?.codeProps.length))
		parts.push("Review unmatched properties and fix them with propMap before writing.");
	if (results.some((r) => r.status === "skeleton"))
		parts.push("Skeleton results need the code component: pass codeComponent.path (or codeSource) for them.");
	const unwritten = generated.filter((r) => r.file && !r.file.written);
	// Files that exist with other content: write: true alone won't replace them.
	const differing = unwritten.filter((r) => r.file?.existed && r.file.existingMatches !== true).length;
	const same = unwritten.filter((r) => r.file?.existingMatches === true).length;
	if (generated.length && mode === "inline") parts.push("Save the returned content into the repo yourself (nothing was written).");
	else if (!opts.write && unwritten.length > same) {
		parts.push(
			differing
				? `Call again with write: true to write the files; ${differing === 1 ? "one already exists" : `${differing} already exist`} with different content, so check ${differing === 1 ? "it" : "them"} and add overwrite: true to replace ${differing === 1 ? "it" : "them"}.`
				: "Call again with write: true to write the files.",
		);
	} else if (opts.write && differing) {
		parts.push(
			`${differing === 1 ? "One file already exists" : `${differing} files already exist`} with different content and ${differing === 1 ? "wasn't" : "weren't"} replaced; check the difference, then call again with overwrite: true to replace ${differing === 1 ? "it" : "them"}.`,
		);
	} else if (unwritten.length && unwritten.length === same) {
		parts.push("The files already have this content; nothing needs writing.");
	}
	parts.push(
		opts.remote
			? "Then check them with the figma_audit_code_connect tool, and publish with the Code Connect CLI in your repo (`npx figma connect publish --dry-run` first)."
			: "Then check them with the figma_audit_code_connect tool and run a figma_publish_code_connect dry run (Local Mode; call it directly) before publishing.",
	);
	return parts.join(" ");
}

// ---------------------------------------------------------------------------
// One target
// ---------------------------------------------------------------------------

async function generateOne(
	s: Shared,
	t: GenerateTarget,
	r: ContextTargetResult | undefined,
	nestedLocs: NestedLocations,
	out: GenerateTargetResult,
): Promise<void> {
	const { args, ports, cfg, index } = s;
	const p = pathFor(ports.fs);
	if (!r || !r.ok || !r.context) {
		const err = r?.error ?? { code: "CC_NODE_NOT_FOUND" as CcErrorCode, message: "The node couldn't be read." };
		throw targetError(err.code, err.message);
	}
	const figma = r.context;
	if (!r.library) {
		throw targetError(
			"CC_REMOTE_UNRESOLVED",
			figma.fileKey
				? `The library location of '${figma.name.slice(0, 120)}' isn't known, so the // url= can't be built.`
				: "The open file's key isn't available, so the // url= can't be built. Pass figmaUrl (the component's link).",
		);
	}
	const url = buildFigmaNodeUrl({ fileKey: r.library.fileKey, nodeId: r.library.nodeId, name: figma.fileName });
	const expectedUrl = applyDocumentUrlSubstitutions(url, cfg.urlSubstitutions);
	const nodeKey = `${r.library.fileKey}:${r.library.nodeId}`;
	if (figma.partial) out.warnings.push(`Only part of this component could be read (${figma.partial}).`);
	if (r.maybeVariant) out.warnings.push("This may be a variant of a library component set that couldn't be resolved; check the // url= points at the set.");

	const omitDefaultValues = args.omitDefaultValues ?? true;
	const nestedMode = args.nestedInstances ?? "connected";
	const labelGuess = args.label ?? cfg.effective.label;
	const mappingFor = (label: string): MappingOptions => ({
		omitDefaultValues,
		nestedInstances: nestedMode,
		connectedNested: (main) => nestedLocs.lookup(figma, main, label, index),
		overrides: t.propMap ?? [],
	});

	const resolved = await resolveCodeModel(s, t, figma, nodeKey, labelGuess ?? undefined, mappingFor(labelGuess ?? "Code"));
	out.warnings.push(...resolved.notes);
	const model = resolved.model;
	const framework = model?.framework ?? (args.framework && args.framework !== "auto" ? args.framework : "react");
	// The label shown in the report (and suggested for figma.config.json).
	const label = args.label ?? cfg.effective.label ?? frameworkLabel(framework);

	// Format (§6.1.2). Resolved before mapping: the label this file publishes
	// under depends on it, and nested connections and template ids are only
	// shared between docs with the same publish label.
	let format = resolveFormat(s, t, out.warnings);
	const publishLabel = args.label ?? cfg.effective.label ?? defaultLabelForFormat(format);
	const opts = mappingFor(publishLabel);
	const decision = model ? decisionFor(s.decisions, model, figma) : undefined;
	if (decision) opts.decisions = decision;
	const plan = planMapping(figma, model, opts);
	out.warnings.push(...plan.warnings);

	if (format === "react-parser") {
		if (s.cli && s.cli.major >= 2) {
			throw targetError("CC_FORMAT_UNSUPPORTED", "CLI 2.x can't publish figma.connect files; use format: template.");
		}
		if (model && model.framework !== "react") {
			throw targetError("CC_FORMAT_UNSUPPORTED", "The react-parser format needs a React component; use format: template.");
		}
	} else if (s.cli && !s.cli.supportsTemplates) {
		out.warnings.push(`The repo's @figma/code-connect is ${s.cli.version}; template files need 1.4.2+, so upgrade @figma/code-connect.`);
	}
	// A skeleton is only for review, so it's always shown in the maintained format.
	if (plan.status === "skeleton") format = "template";

	// Language and output path (§6.1.3).
	let language: "ts" | "js";
	if (t.outputPath) {
		if (format === "template" && !TEMPLATE_EXT.test(t.outputPath))
			throw targetError("CC_PATH_NOT_CODE_CONNECT", "outputPath must end in .figma.ts or .figma.js for a template file.");
		if (format === "react-parser" && !PARSER_EXT.test(t.outputPath))
			throw targetError("CC_PATH_NOT_CODE_CONNECT", "outputPath must end in .figma.tsx or .figma.jsx for a react-parser file.");
		language = /\.figma\.(ts|tsx)$/.test(t.outputPath) ? "ts" : "js";
	} else if (args.language) {
		language = args.language;
	} else if (ports.mode === "inline" && /\.tsx?$/.test(model?.sourcePath ?? "")) {
		// Inline files rarely include tsconfig.json; a TypeScript source is the better signal.
		language = "ts";
	} else {
		language = await defaultTemplateLanguage(ports.fs, ports.root, s.projectRel);
	}
	const fileBase = model?.framework === "web-components" ? (model.tagName ?? model.componentName) : (model?.componentName ?? pascalIdent(figma.name));
	const extFor = (lang: "ts" | "js") => (format === "react-parser" ? (lang === "ts" ? "tsx" : "jsx") : lang);
	const outputFor = (lang: "ts" | "js") =>
		defaultOutputPath({ cfg, componentName: fileBase, ext: extFor(lang), ...(model?.sourcePath ? { codePath: model.sourcePath } : {}) });
	// Every output path, given or derived from config globs, is resolved inside
	// root before anything reads or writes it (a glob like "../x/**" must not
	// steer even the existence check outside the repo).
	// A symlink at the output path is refused here, on the lexical path: after
	// the realpath below, the write's own symlink check would only see the
	// link's target and replace it.
	const contained = async (rel: string, field: string) =>
		toRepoRelative(
			ports.root,
			await resolveInsideRoot(ports.fs, ports.root, rel, { mustExist: false, field, refuseSymlink: true }),
			p,
		);
	let outRel: string;
	if (t.outputPath) {
		outRel = await contained(t.outputPath, "outputPath");
	} else {
		outRel = outputFor(language);
		// A config whose include only matches the other extension (e.g. *.figma.ts
		// in a repo without tsconfig.json) decides the language: a file the CLI
		// never sees is worse than the "wrong" default.
		if (!args.language && cfg.cc.include !== undefined && !includeMatches(s, outRel)) {
			const other = language === "ts" ? "js" : "ts";
			const alt = outputFor(other);
			if (includeMatches(s, alt)) {
				language = other;
				outRel = alt;
			}
		}
		outRel = await contained(outRel, "the default output path");
	}
	const ext = extFor(language);
	if (s.projectRel !== "." && outRel !== s.projectRel && !outRel.startsWith(`${s.projectRel}/`)) {
		throw targetError("CC_PATH_OUTSIDE_ROOT", `outputPath must be inside the project folder (${s.projectRel}).`);
	}
	// Two targets writing one file would make the second replace (or silently
	// skip) the first's output.
	if (s.usedPaths.has(outRel)) {
		throw targetError("CC_PATH_CONFLICT", `Another target in this call already uses ${outRel}; pass outputPath for this one.`);
	}
	s.usedPaths.add(outRel);

	// Import line and `// source=`.
	let importLine: string | undefined;
	if (model) {
		const imp = await resolveImportFrom(ports.fs, ports.root, cfg, model, {
			...(t.codeComponent?.importFrom ? { importFrom: t.codeComponent.importFrom } : {}),
			outputPath: outRel,
		});
		if (imp.importFrom) model.importFrom = imp.importFrom;
		model.importSource = imp.importSource;
		if (imp.warning) out.warnings.push(imp.warning);
		importLine = importStatement(model, imp.importFrom, imp.importSource);
		if (!importLine && model.framework === "react") {
			out.warnings.push("No import specifier was found, so the snippet has no import line; pass codeComponent.importFrom.");
		}
	}
	const sourcePath = model?.sourcePath;
	let sourceValue: { value: string; form: "repo" | "relative" } | undefined;
	if (sourcePath) {
		const src = await resolveSourceUrl(ports.exec, ports.fs, ports.root, fromRepoRelative(ports.root, sourcePath, p), {
			mode: args.sourceUrl ?? "auto",
			...(args.repoUrl ? { repoUrl: args.repoUrl } : {}),
			...(args.defaultBranch ? { defaultBranch: args.defaultBranch } : {}),
			...(typeof cfg.cc.defaultBranch === "string" ? { cfgDefaultBranch: cfg.cc.defaultBranch } : {}),
			projectDirAbs: s.projectAbs,
		});
		sourceValue = { value: src.source, form: src.form };
		if (src.note) {
			out.warnings.push(
				ports.mode === "inline" && !args.repoUrl
					? "Pass repoUrl so // source= is a link in Dev Mode; using the repo-relative path."
					: src.note,
			);
		}
	}

	// Template id and types reference.
	let templateId: string | undefined;
	if (format === "template") {
		const id = templateIdFor(model?.componentName ?? fileBase, { index, label: publishLabel, nodeKey, taken: s.taken });
		templateId = id.id;
		s.taken.add(id.id);
		if (id.warning) out.warnings.push(id.warning);
	}
	let typesReference: string | undefined;
	if (format === "template" && ports.mode === "repo") {
		const tr = typesReferenceFor(s.cli, args.typesReference ?? "auto");
		typesReference = tr.reference;
		if (tr.warning) out.warnings.push(tr.warning);
	}

	// Emit.
	let content: string;
	if (format === "react-parser") {
		if (!model || !sourcePath) {
			throw targetError("CC_FORMAT_UNSUPPORTED", "The react-parser format needs the code component's path (codeComponent.path or codeSourcePath).");
		}
		let rel = posix.relative(posix.dirname(outRel), sourcePath).replace(/\.(tsx?|jsx?)$/, "");
		if (!rel.startsWith(".")) rel = `./${rel}`;
		content = emitReactParser(plan, {
			url,
			componentName: model.componentName,
			exportKind: model.exportKind,
			importPath: rel,
			figmaName: figma.name,
		});
	} else {
		content = emitTemplate(plan, {
			url,
			...(sourceValue ? { source: sourceValue.value } : {}),
			component: model?.framework === "web-components" ? (model.tagName ?? model.componentName) : (model?.componentName ?? fileBase),
			codeModel: model,
			...(importLine ? { importLine } : {}),
			templateId: templateId ?? fileBase,
			language,
			framework: framework === "web-components" ? "web-components" : framework === "react" ? "react" : "other",
			...(typesReference ? { typesReference } : {}),
			figmaName: figma.name,
			figma,
		});
	}

	// Report fields (filled before the self-check so a failure still explains itself).
	out.figma = figmaSummary(figma, url, args.includeContext ?? args.targets.length === 1);
	out.code = codeSummary(model, resolved.candidates);
	out.mapping = mappingReport(plan);
	out.unmatched = { figmaProperties: plan.unmatchedFigma, codeProps: plan.unmatchedCode };
	if (plan.nested.length) out.nestedInstances = plan.nested;
	const file: FileResult = {
		path: outRel,
		format,
		language,
		...(templateId ? { templateId } : {}),
		...(sourceValue ? { source: sourceValue } : {}),
		content,
		written: false,
		existed: false,
	};
	out.file = file;
	await existingState(ports, outRel, content, file);

	if (plan.status === "skeleton") {
		out.status = "skeleton";
		out.warnings.push("This is a skeleton for review and is never written: a published empty snippet is worse than none. Pass codeComponent.path (or codeSource) to map real props.");
		return;
	}

	// Self-check (§6.1.1 step 8).
	const snippetLanguage = cfg.effective.language ?? (framework === "react" ? "jsx" : framework === "web-components" ? "html" : inferLanguageForLabel(label));
	if (format === "template") {
		const check = selfCheckTemplate({ content, path: outRel, cfg, root: ports.root, url: expectedUrl, figma, language: snippetLanguage });
		out.selfCheck = { approximations: check.approximations, ...(check.ok ? {} : { problems: check.problems.slice(0, 20) }) };
		if (!check.ok) throw targetError("CC_SELF_CHECK_FAILED", "Internal check failed; nothing was written. Please report this.");
	} else {
		const parsed = parseCodeConnectSource(outRel, content, { cfg, root: ports.root });
		const problems = [
			...(parsed.docs.length === 0 ? ["No figma.connect call was found in the output."] : []),
			...parsed.docs.filter((d) => d.url !== expectedUrl).map(() => "The parsed url differs from the one written."),
			...parsed.docs.flatMap((d) => d.issues.filter((i) => i.severity === "error").map((i) => `${i.code}: ${i.message}`)),
		];
		out.selfCheck = { approximations: [], ...(problems.length ? { problems } : {}) };
		if (problems.length) throw targetError("CC_SELF_CHECK_FAILED", "Internal check failed; nothing was written. Please report this.");
	}
	out.status = "generated";

	// Write (§6.1.1 step 9).
	if (args.write) {
		const w = await writeFileInsideRoot(ports.fs, ports.root, outRel, content, { overwrite: args.overwrite === true });
		file.written = w.written;
		file.existed = w.existed;
		if (!w.written) {
			await existingState(ports, outRel, content, file);
			out.warnings.push(
				file.existingMatches
					? `${outRel} already has this content; nothing changed.`
					: `${outRel} already exists and wasn't replaced; pass overwrite: true to replace it.`,
			);
		} else delete file.existingMatches;
	}

	// Checks (§6.1.1 step 10).
	configChecks(s, outRel, format, ext, label, out);
}

async function existingState(ports: Ports, outRel: string, content: string, file: FileResult): Promise<void> {
	if (ports.mode !== "repo") return;
	const p = pathFor(ports.fs);
	const abs = fromRepoRelative(ports.root, outRel, p);
	const st = await ports.fs.lstat(abs);
	if (!st) return;
	file.existed = true;
	if (!st.isFile) return;
	try {
		file.existingMatches = (await ports.fs.readText(abs, LIMITS.writeFileBytes)) === content;
	} catch {
		// Too large or unreadable: it can't equal what we generated.
		file.existingMatches = false;
	}
}

function includeMatches(s: Shared, outRel: string): boolean {
	const include = s.cfg.effective.include ?? [];
	const rel = s.projectRel === "." ? outRel : outRel.slice(s.projectRel.length + 1);
	return include.length > 0 && createMatcher(include, s.cfg.effective.exclude).test(rel);
}

function configChecks(s: Shared, outRel: string, format: "template" | "react-parser", ext: string, label: string, out: GenerateTargetResult): void {
	const { cfg } = s;
	const relToProject = s.projectRel === "." ? outRel : outRel.slice(s.projectRel.length + 1);
	const dir = relToProject.includes("/") ? relToProject.slice(0, relToProject.lastIndexOf("/")) : ".";
	const glob = dir === "." ? `**/*.figma.${ext}` : `${dir}/**/*.figma.${ext}`;
	if (cfg.cc.include !== undefined) {
		if (!includeMatches(s, outRel)) {
			out.warnings.push(`codeConnect.include in ${cfg.path ?? "figma.config.json"} doesn't match ${outRel}. Add "${glob}" to codeConnect.include so the CLI finds it.`);
		}
	} else {
		s.suggestedGlobs.add(glob);
		const w = cfg.issues.find((i) => i.code === "W_CONFIG_NO_INCLUDE");
		out.warnings.push(
			`${w ? w.message : "No codeConnect.include."} See config.suggested for a figma.config.json that includes this file${cfg.path ? "" : " (there is no figma.config.json yet)"}; it isn't written automatically.`,
		);
	}
	const publishLabel = cfg.effective.label ?? (format === "template" ? "Code" : "React");
	if (publishLabel !== label) {
		out.warnings.push(
			`This is reported as label "${label}", but template files take their label from figma.config.json or --label at publish (here: "${publishLabel}"). Set codeConnect.label to "${label}" or pass that label when publishing.`,
		);
	}
}

// ---------------------------------------------------------------------------
// Format, code model, decisions
// ---------------------------------------------------------------------------

function resolveFormat(s: Shared, t: GenerateTarget, warnings: string[]): "template" | "react-parser" {
	const { args, cli, cfg, index } = s;
	if (args.format && args.format !== "auto") return args.format;
	if (t.outputPath) {
		if (PARSER_EXT.test(t.outputPath)) return "react-parser";
		if (TEMPLATE_EXT.test(t.outputPath)) return "template";
	}
	if (cli?.major === 1 && cfg.effective.parser === "react") {
		const own = index.docs.filter((d) => d.config === cfg.path);
		if (own.some((d) => d.format === "react-parser") && !own.some((d) => d.format === "template" || d.format === "batch")) {
			warnings.push("Framework parsers are deprecated; consider `npx figma connect migrate` and template files.");
			return "react-parser";
		}
	}
	return "template";
}

interface ResolvedModel {
	model: CodeModel | null;
	candidates: Array<{ path: string; name: string; matchedBy: string }>;
	notes: string[];
}

async function resolveCodeModel(
	s: Shared,
	t: GenerateTarget,
	figma: FigmaComponentContext,
	nodeKey: string,
	label: string | undefined,
	mappingOptions: MappingOptions,
): Promise<ResolvedModel> {
	const { args, ports, cfg, index } = s;
	const p = pathFor(ports.fs);
	const fw = args.framework ?? "auto";
	const cc = t.codeComponent ?? {};
	const none = (note: string): ResolvedModel => ({ model: null, candidates: [], notes: [note] });
	if (fw === "other") return none("framework is \"other\": props aren't parsed for this framework yet, so only a skeleton is produced.");

	const fromCem = (text: string, where: string): ResolvedModel => {
		let cem: unknown;
		try {
			cem = JSON.parse(text);
		} catch {
			return none(`${where} isn't valid JSON.`);
		}
		const model = cemCodeModel(cem, { ...(cc.tagName ? { tagName: cc.tagName } : {}), figmaName: figma.name });
		if (!model) return none(`No custom element in ${where} matches ${cc.tagName ?? figmaBaseName(figma.name)}; pass codeComponent.tagName.`);
		return { model, candidates: [], notes: [] };
	};
	const explicitReact = async (src: string, path: string | undefined): Promise<ResolvedModel> => {
		let model = reactCodeModel(src, { ...(cc.exportName ? { exportName: cc.exportName } : {}), figmaName: figma.name, ...(path ? { path } : {}) });
		model.discoveredBy = "explicit";
		const notes: string[] = [];
		// An @lit/react wrapper's props are its custom element's: read them from the manifest.
		const lit = model.props.length === 0 ? litWrapperTarget(src, model.componentName) : null;
		if (lit) {
			let cemText: string | null = null;
			const rel = args.manifestPath ?? (cfg.projectDir === "." ? "custom-elements.json" : `${cfg.projectDir}/custom-elements.json`);
			if (args.manifestJson !== undefined) cemText = args.manifestJson;
			else {
				try {
					const abs = await resolveInsideRoot(ports.fs, ports.root, rel, { mustExist: true, field: "manifestPath" });
					cemText = await ports.fs.readText(abs, LIMITS.cemBytes);
				} catch (e) {
					if (e instanceof CcError && (e.code === "CC_INPUT_TOO_LARGE" || e.code === "CC_PATH_OUTSIDE_ROOT")) throw e;
				}
			}
			let cem: unknown = null;
			if (cemText !== null) {
				try {
					cem = JSON.parse(cemText);
				} catch {
					notes.push("The Custom Elements Manifest isn't valid JSON.");
				}
			}
			const enriched = cem ? withLitWrapperProps(model, src, cem, figma.name) : null;
			if (enriched) model = enriched;
			else {
				notes.push(
					`${model.componentName} wraps the custom element ${lit.className} with @lit/react, so its props are the element's. Pass manifestPath (the web components' custom-elements.json) or manifestJson to read them.`,
				);
			}
		}
		return { model, candidates: [], notes };
	};

	if (args.codeSource !== undefined) {
		if (args.codeSource.length > LIMITS.codeSourceArgBytes) {
			throw new CcError("CC_INPUT_TOO_LARGE", `codeSource is limited to ${LIMITS.codeSourceArgBytes / 1024} KB.`);
		}
		let path: string | undefined;
		if (args.codeSourcePath) {
			const abs = await resolveInsideRoot(ports.fs, ports.root, args.codeSourcePath, { mustExist: false, field: "codeSourcePath" });
			path = toRepoRelative(ports.root, abs, p);
		}
		if (fw === "web-components" || path?.endsWith(".json")) return fromCem(args.codeSource, "codeSource");
		return await explicitReact(args.codeSource, path);
	}

	if (cc.path) {
		const abs = await resolveInsideRoot(ports.fs, ports.root, cc.path, { mustExist: true, field: "codeComponent.path" });
		const rel = toRepoRelative(ports.root, abs, p);
		const st = await ports.fs.lstat(abs);
		if (!st?.isFile) throw targetError("CC_PATH_NOT_FOUND", `codeComponent.path isn't a file: ${rel}`);
		if (rel.endsWith(".json")) return fromCem(await ports.fs.readText(abs, LIMITS.cemBytes), rel);
		return await explicitReact(await ports.fs.readText(abs, LIMITS.codeComponentSourceBytes), rel);
	}

	if (fw === "web-components" || cc.tagName) {
		if (args.manifestJson !== undefined) return fromCem(args.manifestJson, "manifestJson");
		const rel = args.manifestPath ?? (cfg.projectDir === "." ? "custom-elements.json" : `${cfg.projectDir}/custom-elements.json`);
		let text: string;
		try {
			const abs = await resolveInsideRoot(ports.fs, ports.root, rel, { mustExist: true, field: "manifestPath" });
			text = await ports.fs.readText(abs, LIMITS.cemBytes);
		} catch (e) {
			if (e instanceof CcError && (e.code === "CC_INPUT_TOO_LARGE" || e.code === "CC_PATH_OUTSIDE_ROOT")) throw e;
			return none(`No Custom Elements Manifest at ${rel}; pass manifestPath or manifestJson.`);
		}
		return fromCem(text, rel);
	}

	const found = await discoverCodeComponent(ports.fs, ports.root, cfg, index, figma.name, {
		nodeKey,
		...(label ? { label } : {}),
		...(args.manifestPath ? { manifestPath: args.manifestPath } : {}),
		...(args.manifestJson !== undefined ? { manifestJson: args.manifestJson } : {}),
		figma,
		mappingOptions,
	});
	const candidates = found.candidates.map(({ path, name, matchedBy }) => ({ path, name, matchedBy }));
	const notes = [...found.notes];
	let model = found.model ?? null;
	if (model && fw !== "auto" && model.framework !== fw) {
		notes.push(`The component found (${model.componentName}) is ${model.framework}, not ${fw}; pass codeComponent.path.`);
		model = null;
	}
	return { model, candidates, notes };
}

function decisionFor(map: Map<string, ComponentDecisions> | null, model: CodeModel, figma: FigmaComponentContext): ComponentDecisions | undefined {
	if (!map) return undefined;
	for (const k of [model.componentName, model.tagName, figmaBaseName(figma.name)]) {
		if (!k) continue;
		const d = map.get(norm(k));
		if (d) return d;
	}
	return undefined;
}

async function loadDecisions(ports: Ports, dir: string, notes: string[]): Promise<Map<string, ComponentDecisions>> {
	const p = pathFor(ports.fs);
	const abs = await resolveInsideRoot(ports.fs, ports.root, dir, { mustExist: true, field: "contractsDir" });
	const entries = (await ports.fs.readdir(abs)).filter((e) => e.type === "file" && e.name.endsWith(".contract.json"));
	if (entries.length > LIMITS.contractFiles) notes.push(`Only the first ${LIMITS.contractFiles} contract files were read.`);
	const contracts: unknown[] = [];
	for (const e of entries.slice(0, LIMITS.contractFiles)) {
		try {
			contracts.push(JSON.parse(await ports.fs.readText(p.join(abs, e.name), LIMITS.contractFileBytes)));
		} catch {
			notes.push(`${e.name.slice(0, 120)} couldn't be read as JSON; skipped.`);
		}
	}
	return decisionsFromContracts(contracts);
}

// ---------------------------------------------------------------------------
// Nested instances that already have Code Connect (mapping §4.11 step 9)
// ---------------------------------------------------------------------------

interface NestedLocations {
	lookup(
		figma: FigmaComponentContext,
		main: { key: string; setKey?: string; id: string },
		label: string,
		index: CodeConnectIndex,
	): { templateId?: string } | null;
}

/**
 * Library locations of the components nested in the targets, so the mapper's
 * synchronous `connectedNested` question can be answered. Remote mains are
 * resolved in one batch; local ones live in the target's own file.
 */
async function resolveNestedLocations(
	deps: CodeConnectToolDeps,
	args: GenerateArgs,
	contexts: Array<ContextTargetResult | undefined>,
	index: CodeConnectIndex,
	docFileKeys: Set<string>,
	signal?: AbortSignal,
): Promise<NestedLocations> {
	const byKey = new Map<string, string>();
	const wanted = (args.nestedInstances ?? "connected") !== "none" && index.docs.length > 0;
	if (wanted) {
		const remote: MainRef[] = [];
		const seen = new Set<string>();
		for (const r of contexts) {
			for (const d of r?.context?.descendants ?? []) {
				const mc = d.mainComponent;
				if (d.type !== "INSTANCE" || !mc?.remote || !mc.key || seen.has(mc.key)) continue;
				seen.add(mc.key);
				remote.push({ key: mc.key, id: mc.id, remote: true, name: mc.setName ?? mc.name, set: mc.setId ? { id: mc.setId, ...(mc.setKey ? { key: mc.setKey } : {}) } : null });
			}
		}
		if (remote.length) {
			let connector: BridgeConnector | null = null;
			let api: CcFigmaApi | null = null;
			try {
				connector = deps.getDesktopConnector ? await deps.getDesktopConnector() : null;
			} catch {
				connector = null;
			}
			try {
				api = deps.getFigmaAPI ? await deps.getFigmaAPI() : null;
			} catch {
				api = null;
			}
			const resolved = await resolveLibraryLocations(remote, {
				activeFileKey: null,
				...(connector ? { keyLookup: (fk: string, keys: string[]) => bridgeKeyLookup(connector as BridgeConnector, fk, keys) } : {}),
				...(deps.getConnectedFiles ? { connectedFiles: deps.getConnectedFiles() } : {}),
				docFileKeys,
				api,
				...(signal ? { signal } : {}),
			});
			for (const [key, loc] of resolved) if (!("unresolved" in loc)) byKey.set(key, `${loc.fileKey}:${loc.nodeId}`);
		}
	}
	return {
		lookup(figma, main, label, idx) {
			if (!wanted) return null;
			const d = figma.descendants.find((x) => x.mainComponent?.id === main.id)?.mainComponent;
			const loc = d && !d.remote ? (figma.fileKey ? `${figma.fileKey}:${d.setId ?? d.id}` : undefined) : byKey.get(main.key);
			if (!loc) return null;
			const doc = (idx.byNode.get(loc) ?? []).find((x) => x.label === label);
			if (!doc) return null;
			return doc.id ? { templateId: doc.id } : {};
		},
	};
}

// ---------------------------------------------------------------------------
// Result fields and trimming
// ---------------------------------------------------------------------------

function pascalIdent(figmaName: string): string {
	const words = figmaBaseName(figmaName).split(/[^A-Za-z0-9]+/).filter(Boolean);
	const id = words.map((w) => w[0].toUpperCase() + w.slice(1)).join("");
	return /^[A-Za-z_$]/.test(id) ? id.slice(0, 100) : `C${id}`.slice(0, 100);
}

function figmaSummary(ctx: FigmaComponentContext, url: string, includeContext: boolean): FigmaSummary {
	const out: FigmaSummary = {
		name: ctx.name,
		nodeId: ctx.nodeId,
		type: ctx.type,
		key: ctx.key,
		fileKey: ctx.fileKey,
		url,
		publishStatus: ctx.publishStatus,
		resolvedFrom: ctx.resolvedFrom,
		remote: ctx.remote,
	};
	if (ctx.partial) out.partial = ctx.partial;
	if (!includeContext) return out;
	out.properties = ctx.properties.map((pr) => ({
		name: pr.via ? `${pr.via.layer} → ${pr.base}` : pr.base,
		type: pr.type,
		...(pr.options ? { options: pr.options } : {}),
		default: pr.defaultValue,
		...(pr.drives?.length ? { drives: pr.drives.map((d) => `${d.field}: ${d.layerPath.join(" / ") || "(root)"}`) } : {}),
	}));
	out.descendants = ctx.descendants;
	out.descendantsTruncated = ctx.descendantsTruncated;
	return out;
}

function codeSummary(model: CodeModel | null, candidates: ResolvedModel["candidates"]): CodeSummary | undefined {
	if (!model) return candidates.length ? { found: false, candidates } : undefined;
	return {
		found: true,
		framework: model.framework,
		...(model.sourcePath ? { path: model.sourcePath } : {}),
		exportName: model.componentName,
		...(model.tagName ? { tagName: model.tagName } : {}),
		...(model.importFrom ? { importFrom: model.importFrom } : {}),
		importSource: model.importSource ?? "none",
		confidence: model.confidence,
		...(model.discoveredBy ? { discoveredBy: model.discoveredBy } : {}),
		...(model.nativeElement ? { nativeElement: model.nativeElement } : {}),
		props: model.props.map((pr) => ({
			name: pr.name,
			kind: pr.kind,
			...(pr.values ? { values: pr.values } : {}),
			...(pr.default !== undefined ? { default: pr.default } : {}),
		})),
		...(candidates.length ? { candidates } : {}),
	};
}

/**
 * Keep the response near the repo's 100 KB target, trimming in the order the
 * spec states, then harder only past the 250 KB ceiling. File content is the
 * deliverable, so it's the last thing to go.
 */
function trimGenerate(r: GenerateResponse): GenerateResponse {
	const over = (limit: number) => jsonBytes(r) > limit;
	const steps: Array<() => void> = [
		() => {
			for (const x of r.results) {
				if (!x.figma) continue;
				delete x.figma.descendants;
				delete x.figma.descendantsTruncated;
			}
		},
		() => {
			for (const x of r.results) {
				for (const pr of x.figma?.properties ?? []) if (pr.options && pr.options.length > 50) pr.options = pr.options.slice(0, 50);
			}
		},
		() => {
			for (const x of r.results) if (x.code?.props && x.code.props.length > 100) x.code.props = x.code.props.slice(0, 100);
		},
	];
	for (const step of steps) {
		if (!over(LIMITS.responseIdealBytes)) return r;
		step();
		r.truncated = true;
	}
	const hard: Array<() => void> = [
		() => {
			for (const x of r.results) if (x.figma) delete x.figma.properties;
		},
		() => {
			for (const x of r.results) for (const m of x.mapping ?? []) delete m.values;
		},
		() => {
			for (const x of r.results) delete x.nestedInstances;
		},
	];
	for (const step of hard) {
		if (!over(LIMITS.responseHardBytes)) return r;
		step();
		r.truncated = true;
	}
	return r;
}
