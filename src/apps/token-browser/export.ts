/**
 * Token Browser downloads: the browsed variables formatted by the same token
 * exporter behind figma_export_tokens. Kept free of ext-apps imports so it
 * can be unit-tested.
 */
import { extractFigmaUrlInfo } from "../../core/figma-api.js";
import { convertFigmaVariablesToDocument, format as formatTokenDocument } from "../../core/tokens/index.js";
import {
	type LibraryVariables,
	describeLibraryFetch,
	inlineLibraryReferences,
	withLibraryVariables,
} from "../../core/tokens/library-variables.js";

/** Formats the Download menu offers (a subset of figma_export_tokens'). */
export const TOKEN_BROWSER_EXPORT_FORMATS = ["dtcg", "css-vars", "tailwind-v4", "scss", "ts-module", "json-flat"] as const;
export type TokenBrowserExportFormat = (typeof TOKEN_BROWSER_EXPORT_FORMATS)[number];

export interface TokenBrowserData {
	variables: any[];
	collections: any[];
	fileInfo?: { name: string };
	[key: string]: any;
}

/** Format the browser's tokens for download. Pure, so it's testable without a server. */
export function exportTokenBrowserData(
	data: TokenBrowserData,
	format: TokenBrowserExportFormat,
	fileKey?: string,
	library?: LibraryVariables,
): { files: Array<{ path: string; content: string }>; warnings: string[] } {
	const payload = { collections: data.collections ?? [], variables: data.variables ?? [] };
	const { document, warnings } = convertFigmaVariablesToDocument(
		library ? withLibraryVariables(payload, library) : payload,
		{ figmaFileKey: fileKey },
	);
	// Same rule as figma_export_tokens: DTCG keeps library sets, other formats get the values.
	const doc = format === "dtcg" ? document : inlineLibraryReferences(document).doc;
	const result = formatTokenDocument(doc, { target: { format } });
	return { files: result.files, warnings: [...(library ? describeLibraryFetch(library) : []), ...warnings, ...result.warnings] };
}

/** The key of the file (or branch) a Figma URL points to. */
export function fileKeyOf(url: string | undefined): string | undefined {
	if (!url) return undefined;
	const info = extractFigmaUrlInfo(url);
	return info ? info.branchId || info.fileKey : undefined;
}

