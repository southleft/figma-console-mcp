/**
 * Every cap the Code Connect feature enforces, in one table (spec §9).
 *
 * Inputs come from repos, Figma files and model-written tool arguments, none of
 * which are trusted to be small. Keeping the numbers here makes them auditable
 * and lets tests import the same values the code checks against.
 */

const KB = 1024;
const MB = 1024 * KB;

export const LIMITS = {
	// Generate
	generateTargets: 25,

	// Inline files (Cloud Mode / no repo)
	inlineFiles: 300,
	inlineFileBytes: 256 * KB,
	inlineTotalBytes: 4 * MB,
	inlinePathChars: 512,

	// Config discovery
	configsIndexed: 20,

	// Repo walk
	walkDepth: 20,
	walkEntries: 50_000,
	walkMatchedFiles: 2_000,
	/** Code Connect files above this are reported unreadable (the backend's template limit). */
	walkFileBytes: 1 * MB,
	/** Docs per `.figma.batch.json`, summed over its groups; batch files can't multiply the doc count without bound. */
	batchEntries: 2_000,
	/** Docs in one index (every file, every batch entry). */
	scanDocs: 20_000,
	/** Bytes read in one scan (Code Connect files plus batch templates); past it the rest is unreadable. */
	scanTotalBytes: 64 * MB,

	// Tokenizer
	tokenizerInputBytes: 1 * MB,
	tokenizerMaxTokens: 200_000,
	tokenizerMaxDepth: 64,

	// Code component sources
	codeComponentSourceBytes: 512 * KB,
	codeSourceArgBytes: 256 * KB,
	cemBytes: 10 * MB,
	contractFiles: 500,
	contractFileBytes: 256 * KB,

	// Config files
	configBytes: 256 * KB,
	packageJsonBytes: 256 * KB,
	cliPackageJsonBytes: 64 * KB,

	// Globs
	globIncludePatterns: 100,
	globExcludePatterns: 100,
	globPatternChars: 512,
	/** Brace expansion output per pattern; a few `{a,b}` groups multiply quickly. */
	globBraceExpansions: 256,

	// propMap
	propMapEntries: 100,
	propMapValues: 200,

	// Figma context
	contextMaxDescendants: 60,
	contextMaxLayerNames: 2_000,
	contextMaxVisit: 20_000,

	// Map
	mapMaxInstances: 500,
	mapDefaultInstances: 100,
	mapNestedDepth: 3,
	mapNestedPerInstance: 30,
	mapMaxTexts: 50,
	mapTextChars: 200,
	mapRestDepth: 12,
	mapRestMaxNodes: 20_000,

	// Render
	renderTemplateBytes: 256 * KB,
	renderSteps: 50_000,
	renderOutputBytes: 64 * KB,
	renderNesting: 4,
	/** Snippet pieces built during one render (charged as they are built, nested templates included). */
	renderPieces: 50_000,
	/** Text built during one render (pieces and computed strings, counted as built). */
	renderBuiltBytes: 4 * MB,

	// Preview
	previewMaxRuns: 20,
	previewDefaultRuns: 10,
	previewMaxBudgetMs: 120_000,
	previewDefaultBudgetMs: 60_000,
	previewMaxFiles: 20,
	previewMaxCombinations: 500,
	previewDefaultCombinations: 100,
	previewMaxPropertyNames: 10,

	// Audit
	auditMaxComponents: 5_000,
	auditListItems: 500,
	auditMaxIssues: 1_000,

	// Publish / unpublish
	publishFiles: 200,

	// CLI timeouts (ms)
	cliParseTimeoutMs: 60_000,
	cliParseTimeoutV1ParsersMs: 120_000,
	cliPublishTimeoutMs: 300_000,
	cliUnpublishTimeoutMs: 120_000,
	cliPreviewTimeoutMs: 120_000,
	cliHelpTimeoutMs: 15_000,

	// CLI output
	cliStreamBytes: 16 * MB,
	cliOutFileBytes: 64 * MB,
	cliLogLines: 200,
	cliLogBytes: 32 * KB,

	// Responses
	responseIdealBytes: 100 * KB,
	responseHardBytes: 250 * KB,

	// Caches
	keyCacheEntries: 2_000,
	keyCacheTtlMs: 10 * 60_000,
	docCacheFiles: 5_000,
	docCacheRoots: 5,
	/** Template text held by the parsed-doc cache (UTF-16 bytes, approximate). */
	docCacheBytes: 64 * MB,
	planRegistryEntries: 50,
	planRegistryTtlMs: 30 * 60_000,
	parseCacheTtlMs: 120_000,

	// Paths
	pathChars: 1024,
	/** Generated or overwritten files. */
	writeFileBytes: 1 * MB,
} as const;

export type LimitName = keyof typeof LIMITS;
