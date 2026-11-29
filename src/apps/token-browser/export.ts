/**
 * Token Browser downloads: the browsed variables formatted by the same token
 * exporter behind figma_export_tokens. Kept free of ext-apps imports so it
 * can be unit-tested.
 */
import { convertFigmaVariablesToDocument, format as formatTokenDocument } from "../../core/tokens/index.js";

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
): { files: Array<{ path: string; content: string }>; warnings: string[] } {
	const { document, warnings } = convertFigmaVariablesToDocument(
		{ collections: data.collections ?? [], variables: data.variables ?? [] },
		{ figmaFileKey: fileKey },
	);
	const result = formatTokenDocument(document, { target: { format } });
	return { files: result.files, warnings: [...warnings, ...result.warnings] };
}

export function fileKeyOf(url: string | undefined): string | undefined {
	const m = url?.match(/figma\.com\/(?:design|file|board|slides|proto)\/([A-Za-z0-9]+)(?:\/branch\/([A-Za-z0-9]+))?/);
	return m ? m[2] || m[1] : undefined;
}

