/**
 * Code Connect tools that run the repo's own @figma/code-connect CLI (spec
 * §6.4–6.6). Local Mode only; src/index.ts (the Cloud build) never imports this
 * module, because these tools spawn processes and read the repository.
 *
 *   figma_preview_code_connect   — Figma-rendered snippets for instances or
 *     property combinations (runs the CLI with the token).
 *   figma_publish_code_connect   — dry run → planId → confirmed real publish.
 *   figma_unpublish_code_connect — files or one node+label, same dry-run model.
 *
 * Spawning the repo's CLI is running code from the repo (D2): these are
 * `destructive`-kind tools, the first spawn of each CLI asks the person to
 * trust it, the CLI runs isolated (codeconnect/cli.ts), and the token is only
 * in the child env of preview and confirmed real runs. This module only
 * registers and wraps; the logic lives in ./codeconnect/{preview,publish,unpublish}.ts.
 */

import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { type CodeConnectCliToolDeps, logToolFailure } from "./codeconnect/cli-workspace.js";
import { toToolError } from "./codeconnect/errors.js";
import { LIMITS } from "./codeconnect/limits.js";
import { handlePreview, type PreviewArgs } from "./codeconnect/preview.js";
import { handlePublish, type PublishArgs } from "./codeconnect/publish.js";
import { FigmaUrl, FileKey, Label, NodeId, Project, RelPath, RepoRoot } from "./codeconnect/schemas.js";
import { handleUnpublish, type UnpublishArgs } from "./codeconnect/unpublish.js";
import { createChildLogger } from "./logger.js";

export type { CodeConnectCliToolDeps } from "./codeconnect/cli-workspace.js";
// Server shutdown stops running CLI children with killAllCliChildren() from
// ./codeconnect/exec-port.js (src/local.ts calls it).

const logger = createChildLogger({ component: "codeconnect" });

// ---------------------------------------------------------------------------
// Descriptions (model-facing; spec §6.4–6.6)
// ---------------------------------------------------------------------------

export const PREVIEW_DESCRIPTION =
	'Render Code Connect snippets on Figma\'s servers with your repo\'s @figma/code-connect CLI, to see what Dev Mode will show before or after publishing. mode: "instances" renders the instances in a frame or selection with their top-level property values; mode: "combinations" renders property combinations of the components in the given Code Connect files. This runs the CLI installed in your repo (code from that folder) with FIGMA_ACCESS_TOKEN from the server environment, and sends the template source and property values to Figma (api.figma.com) for rendering; the first run asks the person to confirm. Values with commas, nested-instance overrides and slot contents can\'t be passed to the CLI, so those snippets are marked approximate. Needs CLI 1.5+. Call this tool directly. Local Mode only.';

export const PUBLISH_DESCRIPTION =
	"Publish your repo's Code Connect files to Figma using the repo's own @figma/code-connect CLI (never downloaded). Run with dryRun: true first (the default): the CLI parses exactly what would be published (no token), the docs are linted against the live components, and you get a planId. To publish, call again with the same arguments as the dry run plus dryRun: false and that planId; the person is asked to confirm. It parses the files again right before publishing and refuses if they, the arguments or the CLI changed since the dry run, or if the docs can't be linted against Figma at that moment (unless ignoreLintErrors: true). This runs code from your repo; the first run asks the person to trust that CLI. The real publish uses FIGMA_ACCESS_TOKEN from the server's environment (a personal access token with Code Connect: Write and File content: Read); the token is never put on a command line or returned. Publishing replaces the published snippets for those components and labels for everyone using the library in Dev Mode; force: true also replaces mappings made in Figma's UI. On a Professional plan, the first publish sets the plan's active library and framework (label); changing it later needs a plan admin. Call this tool directly (figma_call won't run it). Local Mode only.";

export const UNPUBLISH_DESCRIPTION =
	'Remove published Code Connect from Figma using the repo\'s @figma/code-connect CLI: either every component in your Code Connect files (mode: "files"), or one component and label (mode: "node"). Dry run first (default) returns what would be removed and a planId; removing needs the same arguments plus dryRun: false and that planId, and the person\'s confirmation. Developers stop seeing these snippets in Dev Mode for everyone using the library. Node mode removes whatever is published for that node and label, which may have come from another repo or Figma\'s UI. Runs code from your repo with FIGMA_ACCESS_TOKEN from the server environment. Call this tool directly. Local Mode only.';

// ---------------------------------------------------------------------------
// Input schemas (Gemini-safe: no z.any(), no null, no records)
// ---------------------------------------------------------------------------

const PlanId = z
	.string()
	.regex(/^ccp_[0-9a-f]{20}$/)
	.describe("The planId a dry run returned (required with dryRun: false).");

const ConfigPath = RelPath.describe("figma.config.json to use (repo-relative). Default: <project>/figma.config.json.");

const CodeConnectFiles = (max: number) =>
	z.array(RelPath).min(1).max(max).describe(`Repo-relative Code Connect files of the project (at most ${max}). Default: every file the project's include matches.`);

export const PREVIEW_SCHEMA = z.object({
	repoRoot: RepoRoot.optional(),
	project: Project.optional(),
	configPath: ConfigPath.optional(),
	label: Label.optional().describe("Which Code Connect label to render (the CLI has no --label for preview; this picks docs and the config label for the run)."),
	mode: z
		.enum(["instances", "combinations"])
		.describe('"instances": the instances in nodeId / figmaUrl / the selection; "combinations": property combinations of the components in files.'),
	nodeId: NodeId.optional().describe("Instances mode: a frame, instance, component or set. Default: the current selection."),
	figmaUrl: FigmaUrl.optional(),
	fileKey: FileKey.optional().describe("Instances mode with nodeId: the file it is in. Default: the active file."),
	maxRuns: z.number().int().min(1).max(LIMITS.previewMaxRuns).optional().describe("Instances mode: CLI runs (one per distinct set of property values). Default 10."),
	budgetMs: z
		.number()
		.int()
		.min(10_000)
		.max(LIMITS.previewMaxBudgetMs)
		.optional()
		.describe("Instances mode: wall-clock budget; the rest is rendered locally. Default 60000."),
	files: CodeConnectFiles(LIMITS.previewMaxFiles).optional(),
	properties: z
		.array(z.string().min(1).max(128).regex(/^[^-]/))
		.max(LIMITS.previewMaxPropertyNames)
		.optional()
		.describe("Combinations mode: Figma property names to vary (others use defaults). Default: all."),
	maxCombinations: z.number().int().min(1).max(LIMITS.previewMaxCombinations).optional().describe("Combinations mode. Default 100."),
	unique: z.boolean().optional().describe("Combinations mode: report each distinct snippet once (--unique). Default true."),
});

export const PUBLISH_SCHEMA = z.object({
	repoRoot: RepoRoot.optional(),
	project: Project.optional(),
	configPath: ConfigPath.optional(),
	files: CodeConnectFiles(LIMITS.publishFiles).optional(),
	label: Label.optional().describe("Label to publish under (CLI --label). Default: the config's label."),
	dryRun: z.boolean().optional().describe("Default true: parse, lint and return a planId without publishing."),
	planId: PlanId.optional(),
	force: z.boolean().optional().describe("Also replace mappings made in Figma's UI (CLI --force). Default false."),
	batchSize: z.number().int().min(1).max(500).optional().describe("Upload in batches of this many components (CLI --batch-size)."),
	allowUnreadableFiles: z
		.boolean()
		.optional()
		.describe("Publish even if some files can't be parsed. Default false (the CLI gets --exit-on-unreadable-files)."),
	lint: z.boolean().optional().describe("Lint the docs against the live components (needs the Desktop Bridge or a token). Default true."),
	ignoreLintErrors: z.boolean().optional().describe("Publish despite lint errors in the docs. Default false."),
	fileKey: FileKey.optional().describe("Lint only docs pointing at this Figma file."),
});

export const UNPUBLISH_SCHEMA = z.object({
	repoRoot: RepoRoot.optional(),
	project: Project.optional(),
	configPath: ConfigPath.optional(),
	mode: z.enum(["files", "node"]).describe('"files": every component in the project\'s Code Connect files; "node": one component (figmaUrl) and label.'),
	files: CodeConnectFiles(LIMITS.publishFiles).optional(),
	figmaUrl: FigmaUrl.optional().describe("Node mode: the component's Figma URL (with node-id)."),
	label: Label.optional().describe("Node mode: required. Files mode: CLI --label (default: the config's or each file's label)."),
	dryRun: z.boolean().optional().describe("Default true: list what would be removed and return a planId."),
	planId: PlanId.optional(),
});

// ---------------------------------------------------------------------------
// Registration
// ---------------------------------------------------------------------------

async function run(tool: string, work: () => Promise<unknown>): Promise<unknown> {
	try {
		return await work();
	} catch (err) {
		logToolFailure(tool, err);
		return toToolError(err);
	}
}

export function registerCodeConnectCliTools(server: McpServer, deps: CodeConnectCliToolDeps): void {
	if (deps.isRemoteMode) {
		// Defensive: these tools spawn processes and must never exist in Cloud Mode.
		logger.warn("Code Connect CLI tools are Local Mode only; not registered");
		return;
	}

	server.registerTool(
		"figma_preview_code_connect",
		{ description: PREVIEW_DESCRIPTION, inputSchema: PREVIEW_SCHEMA },
		async (args: z.infer<typeof PREVIEW_SCHEMA>, ctx: unknown) => run("preview", () => handlePreview(deps, server, args as PreviewArgs, ctx)) as never,
	);

	server.registerTool(
		"figma_publish_code_connect",
		{ description: PUBLISH_DESCRIPTION, inputSchema: PUBLISH_SCHEMA },
		async (args: z.infer<typeof PUBLISH_SCHEMA>, ctx: unknown) => run("publish", () => handlePublish(deps, server, args as PublishArgs, ctx)) as never,
	);

	server.registerTool(
		"figma_unpublish_code_connect",
		{ description: UNPUBLISH_DESCRIPTION, inputSchema: UNPUBLISH_SCHEMA },
		async (args: z.infer<typeof UNPUBLISH_SCHEMA>, ctx: unknown) =>
			run("unpublish", () => handleUnpublish(deps, server, args as UnpublishArgs, ctx)) as never,
	);
}
