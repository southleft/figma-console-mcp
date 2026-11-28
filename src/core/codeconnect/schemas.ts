/**
 * Shared Zod fragments for the Code Connect tools (spec §6), imported by both
 * tool modules so the Local-only CLI tools and the Cloud-safe tools validate
 * the same inputs the same way.
 *
 * Gemini-safe by construction: no z.any(), no null in unions, arrays of objects
 * instead of records, every string bounded.
 */

import { z } from "zod";
import { LIMITS } from "./limits.js";

export const LABEL_PATTERN = /^[A-Za-z0-9][A-Za-z0-9 ._+()-]{0,39}$/;
export const NODE_ID_PATTERN = /^I?\d+[:-]\d+(;\d+[:-]\d+)*$/;
export const FILE_KEY_PATTERN = /^[A-Za-z0-9]{10,128}$/;

export const NodeId = z
	.string()
	.max(64)
	.regex(NODE_ID_PATTERN, "node id like 42:100");

export const FileKey = z.string().regex(FILE_KEY_PATTERN, "Figma file key");

export const FigmaUrl = z
	.string()
	.max(2048)
	.regex(/^https:\/\//)
	.describe(
		"Figma node URL with node-id, e.g. https://www.figma.com/design/<key>/<name>?node-id=42-100",
	);

export const RepoRoot = z
	.string()
	.min(1)
	.max(LIMITS.pathChars)
	.describe(
		"Absolute path of the repository (the outer boundary for every read and write). Local Mode. Defaults to FIGMA_CODE_CONNECT_ROOT.",
	);

export const Project = z
	.string()
	.min(1)
	.max(LIMITS.pathChars)
	.describe(
		"Code Connect project folder inside repoRoot, where figma.config.json lives (the folder you'd run `figma connect` in). Default: repoRoot.",
	);

export const RelPath = z.string().min(1).max(LIMITS.pathChars);

export const Label = z
	.string()
	.regex(LABEL_PATTERN)
	.describe(
		"Code Connect label: the Dev Mode tab, e.g. React, Web Components, SwiftUI.",
	);

export const Configs = z
	.union([z.literal("auto"), z.array(RelPath).max(LIMITS.configsIndexed)])
	.describe(
		'Which figma.config.json files to index: "auto" finds up to 20 under repoRoot (skipping node_modules and .git), or list their repo-relative paths.',
	);

export const InlineFiles = z
	.array(
		z.object({
			path: z
				.string()
				.min(1)
				.max(LIMITS.inlinePathChars)
				.describe(
					"Repo-relative path, e.g. src/figma/Button.figma.ts or figma.config.json",
				),
			content: z.string().max(LIMITS.inlineFileBytes),
		}),
	)
	.max(LIMITS.inlineFiles)
	.describe(
		"File contents when there's no repoRoot (Cloud Mode): Code Connect files and optionally figma.config.json files. Max 300 files, 256 KB each, 4 MB total.",
	);

// Cloud wording for the same two fields: Cloud schemas have no repoRoot to refer to.
export const ConfigsCloud = Configs.describe(
	'Which figma.config.json files in files to index: "auto" uses up to 20 of them, or list their repo-relative paths.',
);

export const InlineFilesCloud = InlineFiles.describe(
	"Your Code Connect files and figma.config.json files as { path, content }, with repo-relative paths (Cloud Mode can't read your repository). Max 300 files, 256 KB each, 4 MB total.",
);

/** propMap entry (spec §4.11 PropOverride; §6.1 limits). */
export const PropOverrideSchema = z.object({
	figmaProperty: z
		.string()
		.min(1)
		.max(256)
		.describe("Figma property base name (without #id), case-sensitive."),
	codeProp: z
		.string()
		.max(128)
		.regex(/^(?:[A-Za-z_$][\w$]*|aria-invalid|children)$/)
		.optional()
		.describe(
			'Code prop to bind: an identifier, "aria-invalid", or "children".',
		),
	omit: z
		.boolean()
		.optional()
		.describe("Leave this Figma property out of the template."),
	values: z
		.array(
			z.object({
				figma: z.string().max(256).describe("Figma option, e.g. Large"),
				code: z
					.union([z.string().max(256), z.number(), z.boolean()])
					.optional()
					.describe('Code value, e.g. "lg"'),
				omit: z
					.boolean()
					.optional()
					.describe("Leave the attribute out for this option."),
			}),
		)
		.max(LIMITS.propMapValues)
		.optional(),
});
