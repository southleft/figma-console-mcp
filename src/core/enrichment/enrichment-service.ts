/**
 * Enrichment Service
 * Coordinates enrichment of Figma API responses
 */

import type pino from "pino";
import { StyleValueResolver } from "./style-resolver.js";
import { RelationshipMapper } from "./relationship-mapper.js";
import type {
	EnrichedStyle,
	EnrichedVariable,
	EnrichedComponent,
	EnrichedFileData,
	EnrichmentOptions,
	ExportFormat,
} from "../types/enriched.js";

type Logger = pino.Logger;

export class EnrichmentService {
	private logger: Logger;
	private styleResolver: StyleValueResolver;
	private relationshipMapper: RelationshipMapper;

	// Caches
	private fileDataCache: Map<string, any> = new Map();
	private lastEnrichmentTime: Map<string, number> = new Map();
	private CACHE_TTL_MS = 5 * 60 * 1000; // 5 minutes

	constructor(logger: Logger) {
		this.logger = logger;
		this.styleResolver = new StyleValueResolver(logger);
		this.relationshipMapper = new RelationshipMapper(logger);
	}

	/**
	 * Enrich styles response
	 */
	async enrichStyles(
		styles: any[],
		fileKey: string,
		options: EnrichmentOptions = {},
		fileData?: any,
	): Promise<EnrichedStyle[]> {
		if (!options.enrich) {
			return styles; // Return as-is if enrichment not requested
		}

		this.logger.info({ fileKey, count: styles.length }, "Enriching styles");

		try {
			// Get file data for relationships (use provided data if available)
			const data = fileData || await this.getFileDataForEnrichment(fileKey);
			const variables = this.extractVariablesMap(data);

			// Build relationships if requested
			if (options.include_usage) {
				await this.relationshipMapper.buildRelationships(data);
			}

			const enrichedStyles: EnrichedStyle[] = [];

			for (const style of styles) {
				const enriched: EnrichedStyle = {
					...style,
				};

				// Resolve value and variable reference
				if (options.include_exports !== false) {
					const { value, variableRef } =
						await this.styleResolver.resolveStyleValue(
							style,
							variables,
							options.max_depth,
						);

					enriched.resolved_value = value;
					enriched.variable_reference = variableRef;

					// Generate export formats
					if (value && options.export_formats) {
						enriched.export_formats = this.styleResolver.generateExportFormats(
							style.name,
							value,
							style.style_type,
							options.export_formats,
						);
					}
				}

				// Add usage information
				if (options.include_usage) {
					const styleId = style.node_id || style.key || style.id;
					enriched.used_in_components =
						this.relationshipMapper.getComponentsByStyle(styleId);
					enriched.usage_count =
						this.relationshipMapper.getStyleUsageCount(styleId);
				}

				enrichedStyles.push(enriched);
			}

			this.logger.info(
				{ enrichedCount: enrichedStyles.length },
				"Styles enrichment complete",
			);
			return enrichedStyles;
		} catch (error) {
			this.logger.error({ error }, "Failed to enrich styles");
			return styles; // Return original on error
		}
	}

	/**
	 * Enrich variables response
	 */
	async enrichVariables(
		variables: any[],
		fileKey: string,
		options: EnrichmentOptions = {},
		fileData?: any,
	): Promise<EnrichedVariable[]> {
		if (!options.enrich) {
			return variables;
		}

		this.logger.info({ fileKey, count: variables.length }, "Enriching variables");

		try {
			const data = fileData || await this.getFileDataForEnrichment(fileKey);
			const variablesMap = this.extractVariablesMap(data);

			// Build relationships if requested
			if (options.include_usage) {
				await this.relationshipMapper.buildRelationships(data);
			}

			const enrichedVars: EnrichedVariable[] = [];

			for (const variable of variables) {
				const enriched: EnrichedVariable = {
					...variable,
				};

				// Resolve values for all modes — each mode must resolve ITS OWN
				// value, so the modeId is threaded through the resolver (which
				// also keys its cache per mode).
				if (options.include_exports !== false) {
					const resolved_values: Record<string, any> = {};
					for (const modeId of Object.keys(variable.valuesByMode || {})) {
						const resolvedValue = await this.styleResolver.resolveVariableValue(
							variable,
							variablesMap,
							options.max_depth,
							0,
							modeId,
						);
						resolved_values[modeId] = resolvedValue;
					}
					enriched.resolved_values = resolved_values;

					// Generate export formats using first mode. Guard only against
					// null/undefined — legitimate falsy values (0, false, "") must
					// still produce export formats.
					const firstModeValue = Object.values(resolved_values)[0];
					if (
						firstModeValue !== null &&
						firstModeValue !== undefined &&
						options.export_formats
					) {
						enriched.export_formats = this.styleResolver.generateExportFormats(
							variable.name,
							firstModeValue,
							variable.resolvedType,
							options.export_formats,
						);
					}
				}

				// Add usage information
				if (options.include_usage) {
					enriched.used_in_styles =
						this.relationshipMapper.getStylesByVariable(variable.id);
					enriched.used_in_components =
						this.relationshipMapper.getComponentsByVariable(variable.id);
					enriched.usage_count =
						this.relationshipMapper.getVariableUsageCount(variable.id);
				}

				// Add dependencies
				if (options.include_dependencies) {
					enriched.dependencies =
						this.relationshipMapper.getVariableDependencies(variable.id);
				}

				enrichedVars.push(enriched);
			}

			this.logger.info(
				{ enrichedCount: enrichedVars.length },
				"Variables enrichment complete",
			);
			return enrichedVars;
		} catch (error) {
			this.logger.error({ error }, "Failed to enrich variables");
			return variables;
		}
	}

	/**
	 * Enrich component response
	 */
	async enrichComponent(
		component: any,
		fileKey: string,
		options: EnrichmentOptions = {},
		fileData?: any,
	): Promise<EnrichedComponent> {
		if (!options.enrich) {
			return component;
		}

		this.logger.info(
			{ fileKey, componentId: component.id },
			"Enriching component",
		);

		try {
			const enriched: EnrichedComponent = {
				...component,
			};

			const data = fileData || await this.getFileDataForEnrichment(fileKey);

			// Build relationships
			await this.relationshipMapper.buildRelationships(data);

			const stylesUsed = this.collectStylesUsed(component, data);
			if (stylesUsed) {
				enriched.styles_used = stylesUsed;
			}

			const { varsUsed, hardcodedValues, styledProps } = this.collectTokenUsage(
				component,
				this.extractVariablesMap(data),
			);
			enriched.variables_used = varsUsed;
			enriched.hardcoded_values = hardcodedValues;
			enriched.token_coverage = this.tokenCoverage(
				varsUsed.length,
				this.styleBackedCount(enriched.styles_used, styledProps),
				hardcodedValues.length,
			);

			this.logger.info(
				{ componentId: component.id, coverage: enriched.token_coverage },
				"Component enrichment complete",
			);
			return enriched;
		} catch (error) {
			this.logger.error({ error }, "Failed to enrich component");
			return component;
		}
	}

	/**
	 * Enrich file data response
	 */
	async enrichFileData(
		fileData: any,
		options: EnrichmentOptions = {},
	): Promise<EnrichedFileData> {
		if (!options.enrich) {
			return fileData;
		}

		this.logger.info({ fileKey: fileData.fileKey }, "Enriching file data");

		try {
			const enriched: EnrichedFileData = {
				...fileData,
			};

			// Build relationships for statistics
			await this.relationshipMapper.buildRelationships(fileData);

			// Calculate statistics
			const styles = Object.values(fileData.styles || {});
			const variablesMap = this.extractVariablesMap(fileData);
			const variables = Array.from(variablesMap.values());

			const unusedStyles = this.relationshipMapper.getUnusedStyles(styles as any[]);
			const unusedVars = this.relationshipMapper.getUnusedVariables(variables);

			// Only components inside the fetched depth can be scored; a depth-1
			// document is pages only, so coverage is null rather than a false 0.
			const componentNodes = this.findComponentNodes(fileData.document);
			let coverageSum = 0;
			let hardcodedTotal = 0;
			for (const node of componentNodes) {
				const { varsUsed, hardcodedValues, styledProps } = this.collectTokenUsage(
					node,
					variablesMap,
				);
				coverageSum += this.tokenCoverage(
					varsUsed.length,
					this.styleBackedCount(this.collectStylesUsed(node, fileData), styledProps),
					hardcodedValues.length,
				);
				hardcodedTotal += hardcodedValues.length;
			}

			enriched.statistics = {
				total_variables: variables.length,
				total_styles: styles.length,
				total_components: Object.keys(fileData.components || {}).length,
				unused_variables: unusedVars.length,
				unused_styles: unusedStyles.length,
				components_analyzed: componentNodes.length,
				average_token_coverage:
					componentNodes.length > 0
						? Math.round(coverageSum / componentNodes.length)
						: null,
				total_hardcoded_values: hardcodedTotal,
				audit_issues_count: 0, // TODO: Calculate from audit
			};

			// Calculate health score (simple formula)
			const usageRate =
				variables.length > 0
					? ((variables.length - unusedVars.length) / variables.length) * 100
					: 100;
			enriched.health_score = Math.round(usageRate);

			this.logger.info(
				{ health_score: enriched.health_score },
				"File data enrichment complete",
			);
			return enriched;
		} catch (error) {
			this.logger.error({ error }, "Failed to enrich file data");
			return fileData;
		}
	}

	/**
	 * Resolve a node's own style references against the file's style map
	 */
	private collectStylesUsed(node: any, data: any): any[] | undefined {
		if (!node.styles) return undefined;
		const stylesUsed: any[] = [];
		for (const [prop, styleId] of Object.entries(node.styles)) {
			const style = data.styles?.[styleId as string];
			if (style) {
				stylesUsed.push({
					style_id: styleId,
					style_name: style.name,
					style_type: style.style_type,
					property: prop,
				});
			}
		}
		return stylesUsed;
	}

	/**
	 * Walk a node tree for variable-bound vs hardcoded fills, strokes and spacing
	 */
	private collectTokenUsage(
		root: any,
		variables: Map<string, any>,
	): { varsUsed: any[]; hardcodedValues: any[]; styledProps: number } {
		const varsUsed: any[] = [];
		const hardcodedValues: any[] = [];
		// Fills and strokes that use a color style, on any layer: tokenised, not hardcoded.
		let styledProps = 0;

		const walkForTokens = (node: any, path: string = "") => {
			if (!node) return;
			const nodePath = path ? `${path} > ${node.name || node.id}` : (node.name || node.id);

			const bv = node.boundVariables || {};
			const nodeStyles = node.styles || {};
			const fillStyled = Boolean(nodeStyles.fill || nodeStyles.fills);
			const strokeStyled = Boolean(nodeStyles.stroke || nodeStyles.strokes);

			// Check fills
			if (fillStyled) {
				styledProps++;
			} else if (node.fills && Array.isArray(node.fills)) {
				for (let i = 0; i < node.fills.length; i++) {
					const fill = node.fills[i];
					if (fill.type === "SOLID" && fill.visible !== false) {
						const fillBv = bv.fills;
						if (fillBv && (Array.isArray(fillBv) ? fillBv[i] : fillBv)) {
							const varRef = Array.isArray(fillBv) ? fillBv[i] : fillBv;
							if (varRef?.id) {
								const varInfo = variables.get(varRef.id);
								varsUsed.push({
									variableId: varRef.id,
									variableName: varInfo?.name || varRef.id,
									property: "fill",
									nodePath,
								});
							}
						} else {
							// Hardcoded fill
							const c = fill.color;
							if (c) {
								hardcodedValues.push({
									property: "fill",
									value: `rgb(${Math.round(c.r * 255)}, ${Math.round(c.g * 255)}, ${Math.round(c.b * 255)})`,
									nodePath,
								});
							}
						}
					}
				}
			}

			// Check strokes
			if (strokeStyled) {
				styledProps++;
			} else if (node.strokes && Array.isArray(node.strokes)) {
				for (let i = 0; i < node.strokes.length; i++) {
					const stroke = node.strokes[i];
					if (stroke.type === "SOLID" && stroke.visible !== false) {
						const strokeBv = bv.strokes;
						if (strokeBv && (Array.isArray(strokeBv) ? strokeBv[i] : strokeBv)) {
							const varRef = Array.isArray(strokeBv) ? strokeBv[i] : strokeBv;
							if (varRef?.id) {
								const varInfo = variables.get(varRef.id);
								varsUsed.push({
									variableId: varRef.id,
									variableName: varInfo?.name || varRef.id,
									property: "stroke",
									nodePath,
								});
							}
						} else {
							const c = stroke.color;
							if (c) {
								hardcodedValues.push({
									property: "stroke",
									value: `rgb(${Math.round(c.r * 255)}, ${Math.round(c.g * 255)}, ${Math.round(c.b * 255)})`,
									nodePath,
								});
							}
						}
					}
				}
			}

			// Check spacing/sizing tokens
			const spacingProps = ["itemSpacing", "paddingLeft", "paddingRight", "paddingTop", "paddingBottom", "cornerRadius"];
			for (const prop of spacingProps) {
				if (node[prop] !== undefined && node[prop] !== 0) {
					if (bv[prop]?.id) {
						const varInfo = variables.get(bv[prop].id);
						varsUsed.push({
							variableId: bv[prop].id,
							variableName: varInfo?.name || bv[prop].id,
							property: prop,
							nodePath,
						});
					} else {
						hardcodedValues.push({
							property: prop,
							value: node[prop],
							nodePath,
						});
					}
				}
			}

			// Recurse into children
			if (node.children && Array.isArray(node.children)) {
				for (const child of node.children) {
					walkForTokens(child, nodePath);
				}
			}
		};

		walkForTokens(root);
		return { varsUsed, hardcodedValues, styledProps };
	}

	/**
	 * Style-backed properties of a component: color styles on any layer (from the
	 * walk) plus the root's other styles (text, effect, grid), counted once each
	 */
	private styleBackedCount(stylesUsed: any[] | undefined, styledProps: number): number {
		const colorProps = new Set(["fill", "fills", "stroke", "strokes"]);
		const otherRootStyles = (stylesUsed || []).filter((u) => !colorProps.has(u.property)).length;
		return styledProps + otherRootStyles;
	}

	private tokenCoverage(
		vars: number,
		styles: number,
		hardcoded: number,
	): number {
		const total = vars + styles + hardcoded;
		return total > 0 ? Math.round(((vars + styles) / total) * 100) : 100;
	}

	/**
	 * COMPONENT nodes in a document tree; a component set's variants count individually
	 */
	private findComponentNodes(node: any, found: any[] = []): any[] {
		if (!node) return found;
		if (node.type === "COMPONENT") {
			found.push(node);
			return found;
		}
		if (Array.isArray(node.children)) {
			for (const child of node.children) {
				this.findComponentNodes(child, found);
			}
		}
		return found;
	}

	/**
	 * Get file data for enrichment (with caching)
	 * NOTE: This is a placeholder that returns the data passed in
	 * In a full implementation, this would fetch fresh data from Figma API
	 */
	private async getFileDataForEnrichment(fileKey: string, providedData?: any): Promise<any> {
		const now = Date.now();
		const lastEnrich = this.lastEnrichmentTime.get(fileKey) || 0;

		// Return cached if fresh
		if (
			this.fileDataCache.has(fileKey) &&
			now - lastEnrich < this.CACHE_TTL_MS
		) {
			return this.fileDataCache.get(fileKey);
		}

		// If data is provided, use it (from the tool that called us)
		// This avoids redundant API calls since the tool already fetched the data
		const fileData = providedData || {
			styles: {},
			variables: {},
			document: {},
			components: {},
		};

		this.fileDataCache.set(fileKey, fileData);
		this.lastEnrichmentTime.set(fileKey, now);

		return fileData;
	}

	/**
	 * Set file data in cache (called by tools that already have the data)
	 */
	setFileDataCache(fileKey: string, fileData: any): void {
		this.fileDataCache.set(fileKey, fileData);
		this.lastEnrichmentTime.set(fileKey, Date.now());
	}

	/**
	 * Extract variables as a Map for efficient lookup
	 */
	private extractVariablesMap(fileData: any): Map<string, any> {
		const variablesMap = new Map<string, any>();

		if (fileData.variables) {
			for (const [id, variable] of Object.entries(fileData.variables)) {
				variablesMap.set(id, variable);
			}
		}

		return variablesMap;
	}

	/**
	 * Clear all caches
	 */
	clearCache(): void {
		this.fileDataCache.clear();
		this.lastEnrichmentTime.clear();
		this.styleResolver.clearCache();
		this.relationshipMapper.clear();
	}
}
