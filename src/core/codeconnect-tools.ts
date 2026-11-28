/**
 * Code Connect tools that work in Local and Cloud Mode (spec §6.1–6.3):
 *
 *   figma_generate_code_connect — Figma component × code component → a Code
 *     Connect template, with a per-property mapping report. Writes only with
 *     write: true, only inside repoRoot, never over a file without overwrite.
 *   figma_get_code_connect_map — instances in a frame/selection → the code
 *     component each maps to, with a snippet rendered from its own values.
 *   figma_audit_code_connect — coverage and drift for a library, pass/fail.
 *
 * None of them runs the repo's Code Connect CLI: spawning it is running code
 * from the repo, which only the Local-only tools in codeconnect-cli-tools.ts
 * do (behind a trust confirm). Cloud Mode works on files passed by value and
 * writes nothing. This module only orchestrates; the logic lives in
 * ./codeconnect/*.
 *
 * Tool-count hygiene (spec §8 item 10): the Cloud build registers this module,
 * and scripts/update-tool-counts.mjs counts every quoted tool-name literal in
 * it, so the Local-only tools are only ever named inside longer prose.
 */

import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { type AuditArgs, runAudit } from "./codeconnect/audit.js";
import { CcError, toToolError } from "./codeconnect/errors.js";
import { type GenerateArgs, runGenerate } from "./codeconnect/generate.js";
import { LIMITS } from "./codeconnect/limits.js";
import { type MapArgs, runMap } from "./codeconnect/map.js";
import {
	Configs,
	ConfigsCloud,
	FigmaUrl,
	FileKey,
	InlineFiles,
	InlineFilesCloud,
	Label,
	NodeId,
	Project,
	PropOverrideSchema,
	RelPath,
	RepoRoot,
} from "./codeconnect/schemas.js";
import { type CodeConnectToolDeps, okResult, type TextResult } from "./codeconnect/tool-env.js";
import { createChildLogger } from "./logger.js";
import { runAsTaskIfSupported } from "./tasks.js";

export type { CodeConnectToolDeps } from "./codeconnect/tool-env.js";

const logger = createChildLogger({ component: "codeconnect" });

// ---------------------------------------------------------------------------
// Descriptions (model-facing; spec §6.1–6.3). Mode-aware (integration D7):
// the Cloud text never mentions figma_call, toolset settings or the Local-only
// CLI tools, which Cloud doesn't register.
// ---------------------------------------------------------------------------

export const GENERATE_DESCRIPTION =
	"Generate Code Connect files that map a Figma component or component set to your real code component, so Dev Mode and AI code generation use your components instead of invented markup. Reads the component's properties live from Figma (any plan, published or not) and the code component's props from its source (React: cva variants and defaults, TypeScript props, children, native element props; Web Components: custom-elements.json), then maps them: variants → enum props with value mapping (Size=Large → size=\"lg\", State=Disabled → disabled), booleans, text → string props or children, instance swaps and slots → node props or children, and nested instances that already have Code Connect. It never invents a prop the code doesn't declare. Returns the file content, a per-property mapping report and unmatched properties; fix those with propMap before writing. Writes .figma.ts template files only with write: true, only inside repoRoot, never over an existing file unless overwrite: true. Up to 25 components per call. Call this tool directly (figma_call can't run tools that write files). Next: figma_audit_code_connect, then a figma_publish_code_connect dry run. Cloud Mode: pass codeSource (and files for existing Code Connect); content is returned, nothing is written.";

export const MAP_DESCRIPTION =
	"For the instances in a frame (or the current selection), return the code component each one maps to through your repo's Code Connect files, with a snippet rendered from that instance's actual property values (Size=Large, Label=\"Save\", swapped icon…) and the imports it needs. Call this before writing code from a design so the code uses your real components. Pass nodeId with the file open in Figma, or a figmaUrl (read over REST when the file isn't open). Instances with no Code Connect are listed under `unmapped` — don't invent components for them; build them from the design or ask. Connected instances inside unmapped ones are returned too. Snippets are rendered locally from the templates; slots show as placeholders and anything not exact is listed under `approximations` (for Figma-rendered snippets, use figma_preview_code_connect). Source of truth is your repo (Local Mode: repoRoot; Cloud Mode: pass files): mappings published from another repo or made in Figma's UI can't be read through Figma's public APIs.";

export const AUDIT_DESCRIPTION =
	"Check Code Connect for a Figma library against your repo: coverage per label and per figma.config.json (which components are mapped, which aren't, with likely code counterparts), and drift — Code Connect files that point at deleted nodes or variants, use property names or variant values that no longer exist, reference missing layers, target unpublished components, or that the Code Connect CLI 2.x would refuse (non-template files matched by include, files without a // url= line, unsupported imports). The CLI doesn't check template property names, so these otherwise show up as broken snippets in Dev Mode. Read-only and static: it never runs the repo's CLI (for exactly what the CLI would publish, run a figma_publish_code_connect dry run). Returns status pass/fail (failOn, minCoverage) so it can gate CI.";

export const GENERATE_DESCRIPTION_CLOUD =
	"Generate Code Connect files that map a Figma component or component set to your real code component, so Dev Mode and AI code generation use your components instead of invented markup. Reads the component's properties live from Figma (any plan, published or not) and the code component's props from its source (React: cva variants and defaults, TypeScript props, children, native element props; Web Components: custom-elements.json), then maps them: variants → enum props with value mapping (Size=Large → size=\"lg\", State=Disabled → disabled), booleans, text → string props or children, instance swaps and slots → node props or children, and nested instances that already have Code Connect. It never invents a prop the code doesn't declare. Pass codeSource (the code component's source, one target) and files (your existing Code Connect files and figma.config.json); the file content is returned with a per-property mapping report and unmatched properties to fix with propMap. Nothing is written: save the content into your repo. Up to 25 components per call. Next: figma_audit_code_connect, then publish with the Code Connect CLI in your repo (`npx figma connect publish --dry-run` first).";

export const MAP_DESCRIPTION_CLOUD =
	"For the instances in a frame (or the current selection), return the code component each one maps to through your repo's Code Connect files, with a snippet rendered from that instance's actual property values (Size=Large, Label=\"Save\", swapped icon…) and the imports it needs. Call this before writing code from a design so the code uses your real components. Pass nodeId with the file open in Figma, or a figmaUrl (read over REST when the file isn't open). Instances with no Code Connect are listed under `unmapped` — don't invent components for them; build them from the design or ask. Connected instances inside unmapped ones are returned too. Snippets are rendered locally from the templates; slots show as placeholders and anything not exact is listed under `approximations` (Figma-rendered snippets come from the Code Connect CLI's preview in your repo). Pass files (your Code Connect files and figma.config.json): they are the source of truth, since mappings published from another repo or made in Figma's UI can't be read through Figma's public APIs.";

export const AUDIT_DESCRIPTION_CLOUD =
	"Check Code Connect for a Figma library against your repo: coverage per label and per figma.config.json (which components are mapped, which aren't, with likely code counterparts), and drift — Code Connect files that point at deleted nodes or variants, use property names or variant values that no longer exist, reference missing layers, target unpublished components, or that the Code Connect CLI 2.x would refuse (non-template files matched by include, files without a // url= line, unsupported imports). The CLI doesn't check template property names, so these otherwise show up as broken snippets in Dev Mode. Pass files (your Code Connect files and figma.config.json). Read-only and static: it never runs the CLI (for exactly what it would publish, run `npx figma connect publish --dry-run` in your repo). Returns status pass/fail (failOn, minCoverage) so it can gate CI.";

export function codeConnectDescriptions(isRemoteMode: boolean): { generate: string; map: string; audit: string } {
	return isRemoteMode
		? { generate: GENERATE_DESCRIPTION_CLOUD, map: MAP_DESCRIPTION_CLOUD, audit: AUDIT_DESCRIPTION_CLOUD }
		: { generate: GENERATE_DESCRIPTION, map: MAP_DESCRIPTION, audit: AUDIT_DESCRIPTION };
}

// ---------------------------------------------------------------------------
// Input schemas (Gemini-safe: no z.any(), no null, no records)
// ---------------------------------------------------------------------------

const FigmaSourceSchema = z
	.enum(["auto", "bridge", "rest"])
	.optional()
	.describe('Where to read Figma from: "auto" (bridge when it is on the file, else REST), "bridge" or "rest".');

const CodeComponentSchema = z
	.object({
		path: RelPath.optional().describe("Repo-relative path of the component source (.tsx/.jsx) or a custom-elements.json."),
		exportName: z
			.string()
			.max(128)
			.regex(/^[A-Za-z_$][\w$]*$/)
			.optional()
			.describe("Export to use when the file exports several components."),
		importFrom: z
			.string()
			.max(256)
			.regex(/^[^\s"'`\\]+$/)
			.optional()
			.describe('Module specifier for the import line Dev Mode shows, e.g. "@acme/ui".'),
		tagName: z
			.string()
			.max(128)
			.regex(/^[a-z][a-z0-9]*-[a-z0-9-]*$/)
			.optional()
			.describe("Web components: the custom element tag, e.g. acme-button."),
	})
	.describe("The code component. Omit to discover it from existing Code Connect, custom-elements.json or common component folders.");

const TargetSchema = z.object({
	nodeId: NodeId.optional().describe(
		"Component set, component, variant, or an instance of one. Omit only with a single target to use the first selected node.",
	),
	figmaUrl: FigmaUrl.optional(),
	codeComponent: CodeComponentSchema.optional(),
	propMap: z
		.array(PropOverrideSchema)
		.max(LIMITS.propMapEntries)
		.optional()
		.describe("Overrides for the automatic mapping, per Figma property: codeProp, omit, or a value map."),
	outputPath: RelPath.optional().describe(
		"Repo-relative output path ending in .figma.ts or .figma.js (template) or .figma.tsx/.figma.jsx (react-parser). Default: next to the code component when include matches there.",
	),
});

export const GENERATE_SCHEMA = z.object({
	targets: z.array(TargetSchema).min(1).max(LIMITS.generateTargets).describe("1–25 Figma components to generate Code Connect for."),
	repoRoot: RepoRoot.optional(),
	project: Project.optional(),
	configPath: RelPath.optional().describe("figma.config.json to use (repo-relative). Default: <project>/figma.config.json."),
	configs: Configs.optional(),
	files: InlineFiles.optional(),
	format: z
		.enum(["auto", "template", "react-parser"])
		.optional()
		.describe('"template" (.figma.ts, the maintained format) or "react-parser" (legacy figma.connect, CLI 1.x only). Default auto.'),
	framework: z.enum(["auto", "react", "web-components", "other"]).optional(),
	language: z.enum(["ts", "js"]).optional().describe("Template language. Default ts when the project has a tsconfig.json."),
	label: Label.optional(),
	sourceUrl: z
		.enum(["auto", "repo", "relative"])
		.optional()
		.describe("// source= as a repo URL (Dev Mode shows a link) or a repo-relative path. Default auto (repo URL when a git remote is found)."),
	repoUrl: z
		.string()
		.max(512)
		.regex(/^https:\/\//)
		.optional()
		.describe("Base https URL of the repository for // source= links (instead of the git remote)."),
	defaultBranch: z.string().max(128).regex(/^[\w./-]+$/).optional(),
	typesReference: z
		.enum(["auto", "never"])
		.optional()
		.describe("auto adds a /// <reference types> line when the repo's @figma/code-connect ships the types."),
	write: z.boolean().optional().describe("Write the files (Local Mode). Default false: content is only returned."),
	overwrite: z.boolean().optional().describe("Replace existing files. Default false."),
	omitDefaultValues: z.boolean().optional().describe("Leave out props whose value is the code default. Default true."),
	nestedInstances: z
		.enum(["connected", "exposed", "none"])
		.optional()
		.describe("Which nested instances to render inside the snippet. Default connected (those with Code Connect)."),
	manifestPath: RelPath.optional().describe("custom-elements.json path (Local Mode). Default: the project's custom-elements.json."),
	manifestJson: z.string().max(LIMITS.cemBytes).optional().describe("Custom Elements Manifest JSON text."),
	contractsDir: RelPath.optional().describe("Folder of *.contract.json component contracts with recorded mapping decisions (Local Mode)."),
	codeSource: z
		.string()
		.max(LIMITS.codeSourceArgBytes)
		.optional()
		.describe("The code component's source text (single target), e.g. in Cloud Mode."),
	codeSourcePath: RelPath.optional().describe("With codeSource: the repo-relative path, for // source= and the import."),
	fileKey: FileKey.optional().describe("Route bridge reads to this open file."),
	includeContext: z
		.boolean()
		.optional()
		.describe("Include the Figma properties and layers per result. Default true for one target, false for more."),
});

export const MAP_SCHEMA = z.object({
	nodeId: NodeId.optional().describe("Frame, instance, component or set. Default: the current selection."),
	figmaUrl: FigmaUrl.optional(),
	fileKey: FileKey.optional().describe("With nodeId: the file it is in. Default: the active file."),
	figmaSource: FigmaSourceSchema,
	repoRoot: RepoRoot.optional(),
	configs: Configs.optional(),
	files: InlineFiles.optional(),
	label: Label.optional().describe("Which label to show when a component has Code Connect for several. Default: the first config's label."),
	includeNested: z.boolean().optional().describe("Also list instances nested inside mapped instances. Default false."),
	expandSlots: z
		.boolean()
		.optional()
		.describe("Render slot contents through their Code Connect instead of placeholders (approximate). Default false."),
	maxInstances: z.number().int().min(1).max(LIMITS.mapMaxInstances).optional().describe("Default 100."),
});

export const AUDIT_SCHEMA = z.object({
	repoRoot: RepoRoot.optional(),
	files: InlineFiles.optional(),
	configs: Configs.optional(),
	libraryFileKey: FileKey.optional().describe(
		"The library file to audit (bridge reads go to it). Default: the file most Code Connect files point at, else fileKey, else the active file.",
	),
	figmaSource: FigmaSourceSchema,
	label: Label.optional().describe("Audit only Code Connect with this label. Default: all."),
	checks: z
		.object({
			layers: z.boolean().optional(),
			codeProps: z.boolean().optional(),
			publishStatus: z.boolean().optional(),
			config: z.boolean().optional(),
		})
		.optional()
		.describe("Turn individual checks off (all default true)."),
	suggest: z.boolean().optional().describe("Suggest code counterparts for unmapped components. Default true."),
	componentsDir: RelPath.optional().describe("Repo-relative folder to look for code components in (suggestions)."),
	failOn: z
		.enum(["error", "warning", "never"])
		.optional()
		.describe('Fail on errors (default), on warnings too, or "never".'),
	minCoverage: z.number().min(0).max(100).optional().describe("Fail when coverage (percent of non-private components) is below this."),
	maxComponents: z.number().int().min(1).max(LIMITS.auditMaxComponents).optional().describe("Default 2000."),
	fileKey: FileKey.optional().describe(
		"Library file to read only when libraryFileKey isn't set and no Code Connect file has a // url= line. To choose the library, use libraryFileKey.",
	),
});

/**
 * Cloud Mode schemas (integration D6): Cloud lists every tool on every
 * message, so fields that can only fail there are left out. The handlers
 * still refuse them with CC_LOCAL_ONLY for clients that send them anyway.
 * fileKey stays: in Cloud it picks the file to read over REST when the paired
 * plugin is on another one.
 */
export const GENERATE_SCHEMA_CLOUD = GENERATE_SCHEMA.omit({
	repoRoot: true,
	project: true,
	write: true,
	overwrite: true,
	manifestPath: true,
	contractsDir: true,
}).extend({
	configPath: RelPath.optional().describe("Which figma.config.json in files to use. Default: figma.config.json."),
	configs: ConfigsCloud.optional(),
	files: InlineFilesCloud.describe(
		"Files from your repository as { path, content }, with repo-relative paths: your existing Code Connect files and figma.config.json, and optionally the code component source that codeComponent.path names (Cloud Mode can't read your repository). Max 300 files, 256 KB each, 4 MB total.",
	).optional(),
	fileKey: FileKey.optional().describe(
		"The Figma file the targets are in: read from the paired plugin when it is on that file, else over REST.",
	),
});

export const MAP_SCHEMA_CLOUD = MAP_SCHEMA.omit({ repoRoot: true }).extend({
	configs: ConfigsCloud.optional(),
	files: InlineFilesCloud.optional(),
});

export const AUDIT_SCHEMA_CLOUD = AUDIT_SCHEMA.omit({ repoRoot: true }).extend({
	files: InlineFilesCloud.optional(),
	configs: ConfigsCloud.optional(),
});

export function codeConnectSchemas(isRemoteMode: boolean) {
	return isRemoteMode
		? { generate: GENERATE_SCHEMA_CLOUD, map: MAP_SCHEMA_CLOUD, audit: AUDIT_SCHEMA_CLOUD }
		: { generate: GENERATE_SCHEMA, map: MAP_SCHEMA, audit: AUDIT_SCHEMA };
}

// ---------------------------------------------------------------------------
// Registration
// ---------------------------------------------------------------------------

function logFailure(tool: string, err: unknown): void {
	// Codes only: messages can carry repo paths and Figma names.
	logger.warn({ tool, code: err instanceof CcError ? err.code : "CC_INTERNAL" }, "Code Connect tool failed");
}

export function registerCodeConnectTools(server: McpServer, deps: CodeConnectToolDeps): void {
	const descriptions = codeConnectDescriptions(deps.isRemoteMode);
	const schemas = codeConnectSchemas(deps.isRemoteMode);
	server.registerTool(
		"figma_generate_code_connect",
		{ description: descriptions.generate, inputSchema: schemas.generate },
		async (args: z.infer<typeof GENERATE_SCHEMA>) => {
			try {
				const result = await runGenerate(deps, args as GenerateArgs);
				logger.info({ tool: "generate", ...result.summary }, "Code Connect generate finished");
				return okResult(result) as never;
			} catch (err) {
				logFailure("generate", err);
				return toToolError(err) as never;
			}
		},
	);

	server.registerTool(
		"figma_get_code_connect_map",
		{ description: descriptions.map, inputSchema: schemas.map },
		async (args: z.infer<typeof MAP_SCHEMA>, ctx: unknown) =>
			// Bridge loops and REST lookups can outlast client timeouts on big frames;
			// as a task the signal stops them on tasks/cancel.
			runAsTaskIfSupported(ctx, (signal) => guarded("map", () => runMap(deps, args as MapArgs, signal)), {
				statusMessage: "Mapping instances to Code Connect…",
			}) as never,
	);

	server.registerTool(
		"figma_audit_code_connect",
		{ description: descriptions.audit, inputSchema: schemas.audit },
		async (args: z.infer<typeof AUDIT_SCHEMA>, ctx: unknown) =>
			runAsTaskIfSupported(ctx, (signal) => guarded("audit", () => runAudit(deps, args as AuditArgs, signal)), {
				statusMessage: "Auditing Code Connect…",
			}) as never,
	);
}

/**
 * Inside a task a thrown error would surface as bare text; return the
 * structured `{ error, code, hint }` result in both paths instead.
 */
async function guarded(tool: string, work: () => Promise<unknown>): Promise<TextResult> {
	try {
		return okResult(await work());
	} catch (err) {
		logFailure(tool, err);
		return toToolError(err);
	}
}
