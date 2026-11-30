/**
 * Public surface of the token sync engine.
 *
 * Re-exports the canonical types, the parser/formatter dispatchers, the
 * config loader, the alias resolver, and the Figma converter. External
 * callers (tools, tests) should import from here rather than reaching into
 * subdirectories.
 */

export type {
  Token,
  TokenDocument,
  TokenSet,
  TokenType,
  TokenValue,
  TokenDiff,
  FigmaMcpExtensions,
  SyncStrategy,
  ConflictResolution,
  ExportFormat,
  ImportFormat,
  TypographyValue,
  ShadowValue,
  GradientValue,
  GradientStop,
  BorderValue,
  TransitionValue,
} from "./types.js";

export { FIGMA_MCP_EXTENSION_KEY } from "./types.js";

export {
  TokensConfigSchema,
  type TokensConfig,
  type OutputTarget,
  type LoadedTokensConfig,
  loadTokensConfig,
  findTokensConfig,
  DEFAULT_TOKENS_CONFIG,
  buildSuggestedScaffold,
  resolveOutputTargets,
  resolveConflictStrategy,
} from "./config.js";

export {
  ExportTokensInputSchema,
  ImportTokensInputSchema,
  ExportFormatSchema,
  ImportFormatSchema,
  SyncStrategySchema,
  ConflictResolutionSchema,
  type ExportTokensInput,
  type ImportTokensInput,
} from "./schemas.js";

export {
  parse,
  detectFormat,
  type ParseInput,
  type ParseResult,
} from "./parsers/index.js";

export {
  format,
  isFormatImplemented,
  type FormatOptions,
  type FormatResult,
} from "./formatters/index.js";

export {
  buildTokenIndex,
  buildTokenLookup,
  type TokenLookupEntry,
  resolveReference,
  resolveAliasChain,
  isOpaqueLibraryRef,
  opaqueLibraryId,
  bareReference,
  pickPrimaryMode,
  pickAliasMode,
  validateAliases,
  formatDtcgReference,
  parseDtcgReference,
  referenceTargetPath,
  slugifySetName,
} from "./alias-resolver.js";

export {
  convertFigmaVariablesToDocument,
  type FigmaVariablesPayload,
  type ConvertOptions,
  type ConvertResult,
} from "./figma-converter.js";

export {
  type DtcgDialect,
  canonicalizeTokenValueForComparison,
  colorLiteralToCanonicalHex,
  colorValueTo2025,
  dimensionLiteralTo2025,
  hexToRawRgba,
  stripRawColorFromValues,
  clamp01,
} from "./dialect.js";

export {
  type LibraryVariables,
  LIBRARY_VARIABLE_LIMIT,
  unknownAliasIds,
  fetchLibraryVariables,
  withLibraryVariables,
  describeLibraryFetch,
  withRemoteAsLibrary,
  isLibraryVariableId,
  libraryReader,
  type Anchor,
  isLibrarySet,
  withoutLibrarySets,
  inlineLibraryReferences,
  canonicalizeLibraryReferences,
  resolveLibraryAliases,
  documentForFormat,
  primaryModeMatters,
  formatDocumentKind,
  skippedWhere,
  type FormatDocumentOptions,
  needsLibraryContext,
  libraryTokenEdits,
  isLibraryWarning,
  skipReferencesToUnresolved,
  type LibrarySummary,
} from "./library-variables.js";
