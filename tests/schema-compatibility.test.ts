import { z } from "zod";
import { containsAnyTypeSchema } from "./helpers/schema";
// Same conversion the MCP SDK applies to tool schemas (server/zod-json-schema-compat).
const zodToJsonSchema = (schema: z.ZodType) =>
	z.toJSONSchema(schema, { target: "draft-7", io: "input" });

/**
 * Schema Compatibility Tests
 *
 * These tests ensure that the MCP tool schemas are strictly typed and compatible
 * with LLMs that require explicit JSON Schema types (like Gemini).
 *
 * The key issue: Gemini models require strictly typed schemas. When z.any() is used,
 * it converts to `{}` (empty schema) in JSON Schema, which Gemini rejects.
 *
 * These tests verify:
 * 1. No schemas produce empty objects `{}` indicating loose typing
 * 2. Schemas accept valid inputs for all supported types
 * 3. Schemas correctly reject invalid inputs
 */

// Define the schemas exactly as they appear in local.ts
const schemas = {
	// figma_update_variable - value parameter
	updateVariableValue: z.union([z.string(), z.number(), z.boolean()]).describe(
		"The new value. For COLOR: hex string like '#FF0000'. For FLOAT: number. For STRING: text. For BOOLEAN: true/false."
	),

	// figma_create_variable - valuesByMode parameter
	createVariableValuesByMode: z.record(z.string(), z.union([z.string(), z.number(), z.boolean()])).optional().describe(
		"Optional initial values by mode ID. Example: { '1:0': '#FF0000', '1:1': '#0000FF' }"
	),

	// figma_instantiate_component - overrides parameter
	instantiateComponentOverrides: z.record(z.string(), z.union([z.string(), z.number(), z.boolean()])).optional().describe(
		"Property overrides (e.g., { 'Button Label': 'Click Me' })"
	),

	// figma_add_component_property - defaultValue parameter
	addComponentPropertyDefaultValue: z.union([z.string(), z.number(), z.boolean()]).describe(
		"Default value for the property. BOOLEAN: true/false, TEXT: string, INSTANCE_SWAP: component key, VARIANT: variant value"
	),

	// figma_edit_component_property - newValue parameter
	editComponentPropertyNewValue: z.object({
		name: z.string().optional().describe("New name for the property"),
		defaultValue: z.union([z.string(), z.number(), z.boolean()]).optional().describe("New default value"),
		preferredValues: z.array(z.object({
			type: z.enum(["COMPONENT", "COMPONENT_SET"]).describe("Type of preferred value"),
			key: z.string().describe("Component or component set key"),
		})).optional().describe("Preferred values (INSTANCE_SWAP only)"),
	}).describe("Object with the values to update"),
};

describe("Schema Compatibility Tests", () => {
	describe("JSON Schema Strict Typing", () => {
		it("updateVariableValue should not contain any empty schemas", () => {
			const jsonSchema = zodToJsonSchema(schemas.updateVariableValue);
			const issues = containsAnyTypeSchema(jsonSchema);
			expect(issues).toEqual([]);
		});

		it("createVariableValuesByMode should not contain any empty schemas", () => {
			const jsonSchema = zodToJsonSchema(schemas.createVariableValuesByMode);
			const issues = containsAnyTypeSchema(jsonSchema);
			expect(issues).toEqual([]);
		});

		it("instantiateComponentOverrides should not contain any empty schemas", () => {
			const jsonSchema = zodToJsonSchema(schemas.instantiateComponentOverrides);
			const issues = containsAnyTypeSchema(jsonSchema);
			expect(issues).toEqual([]);
		});

		it("addComponentPropertyDefaultValue should not contain any empty schemas", () => {
			const jsonSchema = zodToJsonSchema(schemas.addComponentPropertyDefaultValue);
			const issues = containsAnyTypeSchema(jsonSchema);
			expect(issues).toEqual([]);
		});

		it("editComponentPropertyNewValue should not contain any empty schemas", () => {
			const jsonSchema = zodToJsonSchema(schemas.editComponentPropertyNewValue);
			const issues = containsAnyTypeSchema(jsonSchema);
			expect(issues).toEqual([]);
		});
	});

	describe("JSON Schema Structure Validation", () => {
		it("updateVariableValue should produce explicit type array for union", () => {
			const jsonSchema = zodToJsonSchema(schemas.updateVariableValue) as Record<string, unknown>;
			// The converter produces type: ["string", "number", "boolean"] for unions of primitives
			const typeArray = jsonSchema.type;
			expect(Array.isArray(typeArray)).toBe(true);
			expect(typeArray).toContain("string");
			expect(typeArray).toContain("number");
			expect(typeArray).toContain("boolean");
		});

		it("createVariableValuesByMode should have explicit additionalProperties type", () => {
			const jsonSchema = zodToJsonSchema(schemas.createVariableValuesByMode) as Record<string, unknown>;
			// Should have type or anyOf structure (optional produces anyOf)
			expect(jsonSchema.type || jsonSchema.anyOf).toBeDefined();
		});

		it("editComponentPropertyNewValue preferredValues should have explicit object schema", () => {
			const jsonSchema = zodToJsonSchema(schemas.editComponentPropertyNewValue) as Record<string, unknown>;
			const properties = jsonSchema.properties as Record<string, unknown>;
			expect(properties.preferredValues).toBeDefined();
		});
	});

	describe("Zod Schema Validation - Valid Inputs", () => {
		describe("updateVariableValue", () => {
			it("should accept string values (COLOR)", () => {
				expect(() => schemas.updateVariableValue.parse("#FF0000")).not.toThrow();
				expect(() => schemas.updateVariableValue.parse("hello")).not.toThrow();
			});

			it("should accept number values (FLOAT)", () => {
				expect(() => schemas.updateVariableValue.parse(42)).not.toThrow();
				expect(() => schemas.updateVariableValue.parse(3.14)).not.toThrow();
				expect(() => schemas.updateVariableValue.parse(0)).not.toThrow();
				expect(() => schemas.updateVariableValue.parse(-100)).not.toThrow();
			});

			it("should accept boolean values (BOOLEAN)", () => {
				expect(() => schemas.updateVariableValue.parse(true)).not.toThrow();
				expect(() => schemas.updateVariableValue.parse(false)).not.toThrow();
			});
		});

		describe("createVariableValuesByMode", () => {
			it("should accept undefined (optional)", () => {
				expect(() => schemas.createVariableValuesByMode.parse(undefined)).not.toThrow();
			});

			it("should accept valid record with string values", () => {
				expect(() => schemas.createVariableValuesByMode.parse({
					"1:0": "#FF0000",
					"1:1": "#0000FF",
				})).not.toThrow();
			});

			it("should accept valid record with number values", () => {
				expect(() => schemas.createVariableValuesByMode.parse({
					"1:0": 16,
					"1:1": 24,
				})).not.toThrow();
			});

			it("should accept valid record with boolean values", () => {
				expect(() => schemas.createVariableValuesByMode.parse({
					"1:0": true,
					"1:1": false,
				})).not.toThrow();
			});

			it("should accept valid record with mixed value types", () => {
				expect(() => schemas.createVariableValuesByMode.parse({
					"color": "#FF0000",
					"size": 16,
					"enabled": true,
				})).not.toThrow();
			});
		});

		describe("instantiateComponentOverrides", () => {
			it("should accept undefined (optional)", () => {
				expect(() => schemas.instantiateComponentOverrides.parse(undefined)).not.toThrow();
			});

			it("should accept valid override object", () => {
				expect(() => schemas.instantiateComponentOverrides.parse({
					"Button Label": "Click Me",
					"Show Icon": true,
					"Icon Size": 24,
				})).not.toThrow();
			});
		});

		describe("addComponentPropertyDefaultValue", () => {
			it("should accept string values", () => {
				expect(() => schemas.addComponentPropertyDefaultValue.parse("Default Text")).not.toThrow();
				expect(() => schemas.addComponentPropertyDefaultValue.parse("component-key-123")).not.toThrow();
			});

			it("should accept boolean values", () => {
				expect(() => schemas.addComponentPropertyDefaultValue.parse(true)).not.toThrow();
				expect(() => schemas.addComponentPropertyDefaultValue.parse(false)).not.toThrow();
			});

			it("should accept number values", () => {
				expect(() => schemas.addComponentPropertyDefaultValue.parse(0)).not.toThrow();
				expect(() => schemas.addComponentPropertyDefaultValue.parse(100)).not.toThrow();
			});
		});

		describe("editComponentPropertyNewValue", () => {
			it("should accept object with just name", () => {
				expect(() => schemas.editComponentPropertyNewValue.parse({
					name: "New Property Name",
				})).not.toThrow();
			});

			it("should accept object with defaultValue", () => {
				expect(() => schemas.editComponentPropertyNewValue.parse({
					defaultValue: "new default",
				})).not.toThrow();
				expect(() => schemas.editComponentPropertyNewValue.parse({
					defaultValue: true,
				})).not.toThrow();
				expect(() => schemas.editComponentPropertyNewValue.parse({
					defaultValue: 42,
				})).not.toThrow();
			});

			it("should accept object with preferredValues for INSTANCE_SWAP", () => {
				expect(() => schemas.editComponentPropertyNewValue.parse({
					preferredValues: [
						{ type: "COMPONENT", key: "component-key-123" },
						{ type: "COMPONENT_SET", key: "component-set-456" },
					],
				})).not.toThrow();
			});

			it("should accept object with all fields", () => {
				expect(() => schemas.editComponentPropertyNewValue.parse({
					name: "Updated Name",
					defaultValue: "new default",
					preferredValues: [
						{ type: "COMPONENT", key: "key-123" },
					],
				})).not.toThrow();
			});

			it("should accept empty object (all fields optional)", () => {
				expect(() => schemas.editComponentPropertyNewValue.parse({})).not.toThrow();
			});
		});
	});

	describe("Zod Schema Validation - Invalid Inputs", () => {
		describe("updateVariableValue", () => {
			it("should reject null", () => {
				expect(() => schemas.updateVariableValue.parse(null)).toThrow();
			});

			it("should reject undefined", () => {
				expect(() => schemas.updateVariableValue.parse(undefined)).toThrow();
			});

			it("should reject objects", () => {
				expect(() => schemas.updateVariableValue.parse({ value: "test" })).toThrow();
			});

			it("should reject arrays", () => {
				expect(() => schemas.updateVariableValue.parse(["test"])).toThrow();
			});
		});

		describe("createVariableValuesByMode", () => {
			it("should reject records with invalid value types", () => {
				expect(() => schemas.createVariableValuesByMode.parse({
					"1:0": { nested: "object" },
				})).toThrow();
			});

			it("should reject records with array values", () => {
				expect(() => schemas.createVariableValuesByMode.parse({
					"1:0": [1, 2, 3],
				})).toThrow();
			});

			it("should reject records with null values", () => {
				expect(() => schemas.createVariableValuesByMode.parse({
					"1:0": null,
				})).toThrow();
			});
		});

		describe("editComponentPropertyNewValue", () => {
			it("should reject preferredValues with invalid type enum", () => {
				expect(() => schemas.editComponentPropertyNewValue.parse({
					preferredValues: [
						{ type: "INVALID_TYPE", key: "key-123" },
					],
				})).toThrow();
			});

			it("should reject preferredValues without key", () => {
				expect(() => schemas.editComponentPropertyNewValue.parse({
					preferredValues: [
						{ type: "COMPONENT" },
					],
				})).toThrow();
			});

			it("should reject preferredValues without type", () => {
				expect(() => schemas.editComponentPropertyNewValue.parse({
					preferredValues: [
						{ key: "key-123" },
					],
				})).toThrow();
			});

			it("should reject defaultValue with object type", () => {
				expect(() => schemas.editComponentPropertyNewValue.parse({
					defaultValue: { nested: "object" },
				})).toThrow();
			});
		});
	});

	describe("Gemini Compatibility Simulation", () => {
		/**
		 * Simulates what Gemini expects: explicit types in JSON Schema
		 * Gemini fails when it encounters schemas like `{}` or schemas without explicit type
		 */
		it("all schemas should have explicit types (not empty objects)", () => {
			const allSchemas = [
				{ name: "updateVariableValue", schema: schemas.updateVariableValue },
				{ name: "createVariableValuesByMode", schema: schemas.createVariableValuesByMode },
				{ name: "instantiateComponentOverrides", schema: schemas.instantiateComponentOverrides },
				{ name: "addComponentPropertyDefaultValue", schema: schemas.addComponentPropertyDefaultValue },
				{ name: "editComponentPropertyNewValue", schema: schemas.editComponentPropertyNewValue },
			];

			for (const { name, schema } of allSchemas) {
				const jsonSchema = zodToJsonSchema(schema);
				const issues = containsAnyTypeSchema(jsonSchema);

				if (issues.length > 0) {
					throw new Error(`Schema "${name}" has empty schema issues:\n${issues.join("\n")}`);
				}
			}
		});

		it("JSON Schema should have explicit type array for primitive unions", () => {
			const unionSchemas = [
				{ name: "updateVariableValue", schema: schemas.updateVariableValue },
				{ name: "addComponentPropertyDefaultValue", schema: schemas.addComponentPropertyDefaultValue },
			];

			for (const { name, schema } of unionSchemas) {
				const jsonSchema = zodToJsonSchema(schema) as Record<string, unknown>;
				// The converter produces type: ["string", "number", "boolean"] for primitive unions
				const typeArray = jsonSchema.type;
				expect(Array.isArray(typeArray)).toBe(true);
				expect((typeArray as string[]).length).toBeGreaterThan(1);
			}
		});
	});

	// ========================================================================
	// Tuple Regression Tests (Issue #64)
	// ========================================================================
	//
	// z.tuple([...]) emits JSON Schema with `items` as an ARRAY of schemas
	// (the "tuple validation" form from JSON Schema draft-04). Gemini's stricter
	// Function Calling validator rejects this with:
	//   "[{type:'number'},{type:'number'}] is not of type 'object', 'boolean'"
	//
	// The same payload also breaks OpenCode and Codex CLI clients.
	//
	// These tests guard against any contributor reintroducing z.tuple in a
	// tool parameter schema, and verify the canonical safe replacement.
	// ========================================================================

	/** Walk a JSON Schema and return paths where `items` is an array (tuple shape) */
	function findTupleItems(schema: unknown, path = "root"): string[] {
		const found: string[] = [];
		if (schema === null || typeof schema !== "object") return found;

		const obj = schema as Record<string, unknown>;
		if (Array.isArray(obj.items)) {
			found.push(`${path}.items (length=${(obj.items as unknown[]).length})`);
		}

		for (const [key, value] of Object.entries(obj)) {
			if (typeof value === "object" && value !== null) {
				if (Array.isArray(value)) {
					value.forEach((entry, idx) => {
						found.push(...findTupleItems(entry, `${path}.${key}[${idx}]`));
					});
				} else {
					found.push(...findTupleItems(value, `${path}.${key}`));
				}
			}
		}
		return found;
	}

	describe("Tuple schemas (regression for #64)", () => {
		it("documents the bug: z.tuple emits items-as-array (Gemini-incompatible)", () => {
			const tuple = z.tuple([z.number(), z.number()]);
			const json = zodToJsonSchema(tuple);
			const issues = findTupleItems(json);
			// Sanity: confirm the bug shape is what we expect to detect.
			expect(issues.length).toBeGreaterThan(0);
		});

		it("z.array(z.number()).min(2).max(2) is the Gemini-safe replacement for tuples of 2 numbers", () => {
			const fixed = z.array(z.number()).min(2).max(2);
			const json = zodToJsonSchema(fixed) as Record<string, unknown>;
			expect(findTupleItems(json)).toEqual([]);
			expect(json.type).toBe("array");
			expect(json.minItems).toBe(2);
			expect(json.maxItems).toBe(2);
			// items must be an OBJECT schema, not an array of schemas
			expect(typeof json.items).toBe("object");
			expect(Array.isArray(json.items)).toBe(false);
		});

		it("renderedSize codeSpec field (canonical fix shape) emits Gemini-safe items", () => {
			// Mirrors the post-fix shape at src/core/design-code-tools.ts (codeSpecSchema.accessibility.renderedSize).
			// This test fails immediately if a contributor reverts back to z.tuple.
			const renderedSize = z
				.array(z.number())
				.min(2)
				.max(2)
				.optional()
				.describe("Rendered size [width, height] in px");
			const json = zodToJsonSchema(renderedSize);
			expect(findTupleItems(json)).toEqual([]);
		});
	});

	// ========================================================================
	// End-to-end sweep: every tool registered by registerDesignCodeTools
	// must emit Gemini-safe schemas (no items-as-array tuples).
	// ========================================================================
	describe("registerDesignCodeTools schemas (sweep)", () => {
		it("no registered tool emits a tuple-shaped items array", async () => {
			const { registerDesignCodeTools } = await import("../src/core/design-code-tools");

			interface CapturedTool {
				name: string;
				schema: Record<string, z.ZodTypeAny>;
			}
			const captured: CapturedTool[] = [];

			const mockServer = {
				registerTool: (name: string, __cfg: any, _handler: any) => { const _description = __cfg?.description ?? ""; const schema = __cfg?.inputSchema?.shape ?? __cfg?.inputSchema; void _description; void schema;
					captured.push({ name, schema });
				},
			} as any;

			const stubFigmaApi = async () =>
				({
					getNodes: async () => ({}),
					getComponents: async () => ({}),
				}) as any;
			const stubGetUrl = () => null;

			registerDesignCodeTools(mockServer, stubFigmaApi, stubGetUrl, undefined, {
				isRemoteMode: false,
			});

			expect(captured.length).toBeGreaterThan(0);

			const errors: string[] = [];
			for (const tool of captured) {
				// server.tool() takes a raw shape (Record<string, ZodType>); wrap in z.object to validate.
				const wrapped = z.object(tool.schema);
				const json = zodToJsonSchema(wrapped);
				const tupleIssues = findTupleItems(json);
				if (tupleIssues.length > 0) {
					errors.push(`Tool "${tool.name}" has tuple-shaped items at: ${tupleIssues.join(", ")}`);
				}
			}

			if (errors.length > 0) {
				throw new Error(`Gemini-incompatible tuple schemas detected:\n${errors.join("\n")}`);
			}
		});
	});
});

// ============================================================================
// Asset import/export tools (figma_import_svg, figma_import_image,
// figma_export_assets): their real registered schemas, not hand copies.
// ============================================================================
import { IMPORT_SVG_SCHEMA } from "../src/core/asset-tools";
import { IMPORT_IMAGE_SCHEMA } from "../src/core/image-import-tools";
import { EXPORT_ASSETS_SCHEMA } from "../src/core/asset-export-tools";

describe("asset tool schemas are Gemini-safe", () => {
	const assetSchemas: Record<string, z.ZodType> = {
		figma_import_svg: IMPORT_SVG_SCHEMA,
		figma_import_image: IMPORT_IMAGE_SCHEMA,
		figma_export_assets: EXPORT_ASSETS_SCHEMA,
	};
	const walk = (schema: unknown, visit: (node: Record<string, unknown>, path: string) => void, path = "root"): void => {
		if (!schema || typeof schema !== "object") return;
		if (!Array.isArray(schema)) visit(schema as Record<string, unknown>, path);
		for (const [k, v] of Object.entries(schema as Record<string, unknown>)) walk(v, visit, `${path}.${k}`);
	};

	for (const [name, schema] of Object.entries(assetSchemas)) {
		it(`${name}: no z.any()-shaped nodes, tuples, unions, records or propertyNames`, () => {
			const json = zodToJsonSchema(schema);
			expect(containsAnyTypeSchema(json)).toEqual([]);
			const issues: string[] = [];
			walk(json, (node, path) => {
				if (Array.isArray(node.items)) issues.push(`${path}: tuple items`);
				for (const k of ["anyOf", "oneOf", "allOf", "propertyNames", "patternProperties"]) if (k in node) issues.push(`${path}: ${k}`);
				if (node.type === "object" && node.additionalProperties && typeof node.additionalProperties === "object") issues.push(`${path}: record`);
			});
			expect(issues).toEqual([]);
		});
	}
});

// ============================================================================
// FigJam diagram tools (figjam_generate_diagram, figjam_replace_diagram,
// figjam_read_diagram): their real registered schemas in both modes, plus the
// JSON graph schema read returns and generate accepts.
// ============================================================================
import { buildGenerateInputSchema, buildReadInputSchema, buildReplaceInputSchema } from "../src/core/diagram-tools";
import { graphSchema } from "../src/core/diagrams/schemas";

describe("diagram tool schemas are Gemini-safe", () => {
	const walk = (schema: unknown, visit: (node: Record<string, unknown>, path: string) => void, path = "root"): void => {
		if (!schema || typeof schema !== "object") return;
		if (!Array.isArray(schema)) visit(schema as Record<string, unknown>, path);
		for (const [k, v] of Object.entries(schema as Record<string, unknown>)) walk(v, visit, `${path}.${k}`);
	};
	const diagramSchemas: Record<string, z.ZodType> = {};
	for (const isRemoteMode of [false, true]) {
		const mode = isRemoteMode ? "cloud" : "local";
		diagramSchemas[`figjam_generate_diagram (${mode})`] = buildGenerateInputSchema({ isRemoteMode });
		diagramSchemas[`figjam_replace_diagram (${mode})`] = buildReplaceInputSchema({ isRemoteMode });
		diagramSchemas[`figjam_read_diagram (${mode})`] = buildReadInputSchema({ isRemoteMode });
	}
	diagramSchemas.graph = graphSchema;

	for (const [name, schema] of Object.entries(diagramSchemas)) {
		it(`${name}: no z.any()-shaped nodes, $ref, tuples, unions, records or propertyNames`, () => {
			const json = zodToJsonSchema(schema);
			expect(containsAnyTypeSchema(json)).toEqual([]);
			const issues: string[] = [];
			walk(json, (node, path) => {
				if (Array.isArray(node.items)) issues.push(`${path}: tuple items`);
				for (const k of ["$ref", "$defs", "definitions", "anyOf", "oneOf", "allOf", "propertyNames", "patternProperties"]) if (k in node) issues.push(`${path}: ${k}`);
				if (node.type === "object" && node.additionalProperties && typeof node.additionalProperties === "object") issues.push(`${path}: record`);
			});
			expect(issues).toEqual([]);
		});
	}

	it("Cloud schemas have no fileKey (the relay can't target another board)", () => {
		for (const build of [buildGenerateInputSchema, buildReplaceInputSchema, buildReadInputSchema]) {
			const cloud = zodToJsonSchema(build({ isRemoteMode: true })) as { properties: Record<string, unknown> };
			const local = zodToJsonSchema(build({ isRemoteMode: false })) as { properties: Record<string, unknown> };
			expect(Object.keys(cloud.properties)).not.toContain("fileKey");
			expect(Object.keys(local.properties)).toContain("fileKey");
		}
	});
});

// ============================================================================
// Code Connect tools: their real registered schemas (both modes for generate,
// map and audit; the CLI tools are Local Mode only), not hand copies.
// ============================================================================
import {
	AUDIT_SCHEMA,
	AUDIT_SCHEMA_CLOUD,
	GENERATE_SCHEMA,
	GENERATE_SCHEMA_CLOUD,
	MAP_SCHEMA,
	MAP_SCHEMA_CLOUD,
} from "../src/core/codeconnect-tools";
import { PREVIEW_SCHEMA, PUBLISH_SCHEMA, UNPUBLISH_SCHEMA } from "../src/core/codeconnect-cli-tools";

describe("Code Connect tool schemas are Gemini-safe", () => {
	const ccSchemas: Record<string, z.ZodType> = {
		"figma_generate_code_connect (Local)": GENERATE_SCHEMA,
		"figma_generate_code_connect (Cloud)": GENERATE_SCHEMA_CLOUD,
		"figma_get_code_connect_map (Local)": MAP_SCHEMA,
		"figma_get_code_connect_map (Cloud)": MAP_SCHEMA_CLOUD,
		"figma_audit_code_connect (Local)": AUDIT_SCHEMA,
		"figma_audit_code_connect (Cloud)": AUDIT_SCHEMA_CLOUD,
		figma_preview_code_connect: PREVIEW_SCHEMA,
		figma_publish_code_connect: PUBLISH_SCHEMA,
		figma_unpublish_code_connect: UNPUBLISH_SCHEMA,
	};
	const walk = (schema: unknown, visit: (node: Record<string, unknown>, path: string) => void, path = "root"): void => {
		if (!schema || typeof schema !== "object") return;
		if (!Array.isArray(schema)) visit(schema as Record<string, unknown>, path);
		for (const [k, v] of Object.entries(schema as Record<string, unknown>)) walk(v, visit, `${path}.${k}`);
	};

	for (const [name, schema] of Object.entries(ccSchemas)) {
		it(`${name}: no z.any()-shaped nodes, tuples, null types, records or propertyNames`, () => {
			const json = zodToJsonSchema(schema);
			expect(containsAnyTypeSchema(json)).toEqual([]);
			const issues: string[] = [];
			walk(json, (node, path) => {
				if (Array.isArray(node.items)) issues.push(`${path}: tuple items`);
				if (node.type === "null" || (Array.isArray(node.type) && node.type.includes("null"))) issues.push(`${path}: null type`);
				for (const k of ["propertyNames", "patternProperties"]) if (k in node) issues.push(`${path}: ${k}`);
				if (node.type === "object" && node.additionalProperties && typeof node.additionalProperties === "object") issues.push(`${path}: record`);
				// Unions are allowed (configs: "auto" or a list; propMap values), but every branch is typed.
				for (const k of ["anyOf", "oneOf"]) {
					for (const branch of (node[k] as Array<Record<string, unknown>> | undefined) ?? []) {
						if (!("type" in branch) && !("const" in branch) && !("enum" in branch)) issues.push(`${path}.${k}: untyped branch`);
					}
				}
			});
			expect(issues).toEqual([]);
		});
	}
});

// ============================================================================
// figma_import_html: its real schema, built per mode (Local and Cloud).
// ============================================================================
import { buildImportHtmlInput } from "../src/core/html-import/schema";

describe("figma_import_html schema is Gemini-safe", () => {
	for (const isRemoteMode of [false, true]) {
		it(`${isRemoteMode ? "Cloud" : "Local"}: no z.any()-shaped nodes, tuples, unions, records or propertyNames`, () => {
			const json = zodToJsonSchema(buildImportHtmlInput({ isRemoteMode }));
			expect(containsAnyTypeSchema(json)).toEqual([]);
			const issues: string[] = [];
			const walk = (node: unknown, path: string): void => {
				if (!node || typeof node !== "object") return;
				if (!Array.isArray(node)) {
					const n = node as Record<string, unknown>;
					if (Array.isArray(n.items)) issues.push(`${path}: tuple items`);
					for (const k of ["anyOf", "oneOf", "allOf", "propertyNames", "patternProperties"]) if (k in n) issues.push(`${path}: ${k}`);
					if (n.type === "object" && n.additionalProperties && typeof n.additionalProperties === "object") issues.push(`${path}: record`);
				}
				for (const [k, v] of Object.entries(node as Record<string, unknown>)) walk(v, `${path}.${k}`);
			};
			walk(json, "root");
			expect(issues).toEqual([]);
		});
	}
});
