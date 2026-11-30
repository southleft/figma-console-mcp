/**
 * Token Browser downloads: the browsed variables formatted by the same token
 * exporter behind figma_export_tokens. Kept free of ext-apps imports so it
 * can be unit-tested.
 */
import { extractFigmaUrlInfo } from "../../core/figma-api.js";
import { convertFigmaVariablesToDocument, format as formatTokenDocument, type TokenDocument } from "../../core/tokens/index.js";
import { documentForFormat, withRemoteAsLibrary } from "../../core/tokens/library-variables.js";

/** Formats the Download menu offers (a subset of figma_export_tokens'). */
export const TOKEN_BROWSER_EXPORT_FORMATS = ["dtcg", "css-vars", "tailwind-v4", "scss", "ts-module", "json-flat"] as const;
export type TokenBrowserExportFormat = (typeof TOKEN_BROWSER_EXPORT_FORMATS)[number];

export interface TokenBrowserData {
	variables: any[];
	collections: any[];
	fileInfo?: { name: string };
	/** The file the variables were read from, when the fetcher knows it. */
	sourceFileKey?: string;
	[key: string]: any;
}

/** Format the browser's tokens for download. Pure, so it's testable without a server. */
export function exportTokenBrowserData(
	data: TokenBrowserData,
	format: TokenBrowserExportFormat,
	fileKey?: string,
): { files: Array<{ path: string; content: string }>; warnings: string[]; unresolvedLibraryValues: number } {
	return exportTokenBrowserDocument(convertTokenBrowserData(data, fileKey), format);
}

/**
 * The browser's variables as a token document (convert once, format many
 * times). Library collections REST data lists next to the file's own become
 * library sets, as resolveLibraryAliases does for a library read.
 */
export function convertTokenBrowserData(data: TokenBrowserData, fileKey?: string): { document: TokenDocument; warnings: string[] } {
	return convertFigmaVariablesToDocument(
		withRemoteAsLibrary({ collections: data.collections ?? [], variables: data.variables ?? [] }),
		{ figmaFileKey: fileKey },
	);
}

/** One format of a converted document; documentForFormat shares work across formats of one document. */
export function exportTokenBrowserDocument(
	converted: { document: TokenDocument; warnings: string[] },
	format: TokenBrowserExportFormat,
): { files: Array<{ path: string; content: string }>; warnings: string[]; unresolvedLibraryValues: number } {
	// Same rule as figma_export_tokens: DTCG keeps library sets, other formats get the values.
	const { doc, unresolved } = documentForFormat(converted.document, format);
	const result = formatTokenDocument(doc, { target: { format } });
	return { files: result.files, warnings: [...converted.warnings, ...result.warnings], unresolvedLibraryValues: unresolved };
}

/** The key of the file (or branch) a Figma URL points to. */
export function fileKeyOf(url: string | undefined): string | undefined {
	if (!url) return undefined;
	const info = extractFigmaUrlInfo(url);
	return info ? info.branchId || info.fileKey : undefined;
}

