/**
 * Library Tools Tests
 *
 * Unit tests for figma_get_library_component_by_key.
 * Tests registerLibraryTools() with a mock McpServer and FigmaAPI,
 * covering: COMPONENT_SET resolution, COMPONENT fallback, 404 handling,
 * variant key matching, visual spec extraction, and adaptive compression.
 */

import {
	buildImportLibraryVariableScript,
	buildLibraryVariablesScript,
	LIBRARY_LOOKUP_LIMITS,
	registerLibraryTools,
	registerLibraryVariableTools,
} from "../src/core/library-tools";

const AsyncFunction = Object.getPrototypeOf(async () => {}).constructor;
/** Figma's Design-file sandbox refuses any script whose text matches this. */
const SANDBOX_IMPORT = /\bimport\s*(?:\(|\/[/*])/i;
/** Run a plugin script the way the Desktop Bridge does (top-level await/return). */
function runPluginScript(script: string, figma: unknown): Promise<any> {
	if (SANDBOX_IMPORT.test(script)) return Promise.reject(new Error("Syntax error: possible import expression rejected"));
	return new AsyncFunction("figma", script)(figma);
}
/** A promise that never settles, like Figma's team library when it stalls. */
const never = () => new Promise<never>(() => {});

// ============================================================================
// Mock infrastructure
// ============================================================================

interface RegisteredTool {
	name: string;
	description: string;
	schema: any;
	handler: (args: any) => Promise<any>;
}

function createMockServer() {
	const tools: Record<string, RegisteredTool> = {};
	return {
		registerTool: jest.fn(
			(name: string, __cfg: any, handler: any) => { const description = __cfg?.description ?? ""; const schema = __cfg?.inputSchema?.shape ?? __cfg?.inputSchema; void description; void schema;
				tools[name] = { name, description, schema, handler };
			},
		),
		_tools: tools,
		_getTool(name: string): RegisteredTool {
			return tools[name];
		},
	};
}

// ============================================================================
// Mock Figma API data — modeled on real REST responses (see openapi spec)
// ============================================================================

const COMPONENT_SET_KEY = "806826503bbd2ab15d0ff77d076a9406a5a83197";
const STANDALONE_COMPONENT_KEY = "e69126d1478dc2584bb57b9bf813ce5dcec239fb";
const UNKNOWN_KEY = "0000000000000000000000000000000000000000";

const FILE_KEY = "library-file-key-abc";
const SET_NODE_ID = "1:100";

// /v1/component_sets/{key} response — wraps PublishedComponentSet in meta
const MOCK_COMPONENT_SET_RESPONSE = {
	status: 200,
	error: false,
	meta: {
		key: COMPONENT_SET_KEY,
		file_key: FILE_KEY,
		node_id: SET_NODE_ID,
		name: "Button",
		description: "Primary action button",
		thumbnail_url: "https://thumbnails.figma.com/btn.png",
		created_at: "2023-01-15T12:00:00Z",
		updated_at: "2023-09-29T14:57:08Z",
		user: { id: "u1", handle: "designer", img_url: "https://example.com/u.png" },
		containing_frame: {
			name: "Buttons",
			nodeId: "1:90",
			pageId: "0:1",
			pageName: "Components",
		},
	},
};

// /v1/components/{key} response — for a standalone component
const MOCK_STANDALONE_COMPONENT_RESPONSE = {
	status: 200,
	error: false,
	meta: {
		key: STANDALONE_COMPONENT_KEY,
		file_key: FILE_KEY,
		node_id: "2:200",
		name: "circle-button",
		description: "Standalone circular icon button",
		thumbnail_url: "https://thumbnails.figma.com/circle.png",
		created_at: "2023-01-27T17:56:19Z",
		updated_at: "2023-01-27T17:56:19Z",
		user: { id: "u1", handle: "designer" },
	},
};

// /v1/files/{file_key}/nodes?ids=...&depth=2 response — wraps each node in { document }
const MOCK_SET_NODES_RESPONSE = {
	nodes: {
		[SET_NODE_ID]: {
			document: {
				id: SET_NODE_ID,
				name: "Button",
				type: "COMPONENT_SET",
				absoluteBoundingBox: { x: 0, y: 0, width: 200, height: 80 },
				fills: [{ type: "SOLID", color: { r: 0, g: 0.4, b: 1, a: 1 } }],
				cornerRadius: 8,
				componentPropertyDefinitions: {
					"Variant": {
						type: "VARIANT",
						defaultValue: "Primary",
						variantOptions: ["Primary", "Secondary", "Ghost"],
					},
					"Show Icon": {
						type: "BOOLEAN",
						defaultValue: false,
					},
					"Label": {
						type: "TEXT",
						defaultValue: "Click me",
					},
				},
				children: [
					{
						id: "1:101",
						name: "Variant=Primary",
						type: "COMPONENT",
						fills: [{ type: "SOLID", color: { r: 0, g: 0.4, b: 1, a: 1 } }],
						cornerRadius: 8,
					},
					{
						id: "1:102",
						name: "Variant=Secondary",
						type: "COMPONENT",
						fills: [{ type: "SOLID", color: { r: 0.5, g: 0.5, b: 0.5, a: 1 } }],
						cornerRadius: 8,
					},
					{
						id: "1:103",
						name: "Variant=Ghost",
						type: "COMPONENT",
						fills: [],
						cornerRadius: 8,
					},
				],
			},
		},
	},
};

// /v1/files/{file_key}/components response — used to map variant node_ids to keys
const MOCK_COMPONENTS_LIST_RESPONSE = {
	meta: {
		components: [
			{
				key: "variant-primary-key",
				file_key: FILE_KEY,
				node_id: "1:101",
				name: "Variant=Primary",
				containing_frame: { nodeId: SET_NODE_ID, name: "Button" },
			},
			{
				key: "variant-secondary-key",
				file_key: FILE_KEY,
				node_id: "1:102",
				name: "Variant=Secondary",
				containing_frame: { nodeId: SET_NODE_ID, name: "Button" },
			},
			{
				key: "variant-ghost-key",
				file_key: FILE_KEY,
				node_id: "1:103",
				name: "Variant=Ghost",
				containing_frame: { nodeId: SET_NODE_ID, name: "Button" },
			},
			// Unrelated component in the same file — should NOT appear in variants[]
			{
				key: "unrelated-key",
				file_key: FILE_KEY,
				node_id: "9:999",
				name: "Other Component",
			},
		],
	},
};

const MOCK_STANDALONE_NODES_RESPONSE = {
	nodes: {
		"2:200": {
			document: {
				id: "2:200",
				name: "circle-button",
				type: "COMPONENT",
				absoluteBoundingBox: { x: 0, y: 0, width: 48, height: 48 },
				cornerRadius: 24,
				fills: [{ type: "SOLID", color: { r: 1, g: 1, b: 1, a: 1 } }],
				// Note: standalone COMPONENT can have componentPropertyDefinitions too
				componentPropertyDefinitions: {
					"Icon": { type: "INSTANCE_SWAP", defaultValue: "" },
				},
			},
		},
	},
};

// ============================================================================
// Helpers
// ============================================================================

function notFoundError(): Error {
	return new Error(`Figma API error (404): {"status":404,"err":"Not found"}`);
}

function forbiddenError(): Error {
	return new Error(`Figma API error (403): {"err":"Forbidden"}`);
}

function rateLimitError(): Error {
	return new Error(`Figma API error (429): {"err":"Rate limited"}`);
}

function parseResult(result: any): any {
	expect(result.content).toBeDefined();
	expect(result.content[0].type).toBe("text");
	return JSON.parse(result.content[0].text);
}

function createMockFigmaAPI(overrides: Record<string, jest.Mock> = {}) {
	return {
		getComponentSetByKey: jest
			.fn()
			.mockResolvedValue(MOCK_COMPONENT_SET_RESPONSE),
		getComponentByKey: jest
			.fn()
			.mockResolvedValue(MOCK_STANDALONE_COMPONENT_RESPONSE),
		getNodes: jest
			.fn()
			.mockImplementation((_fileKey: string, nodeIds: string[]) => {
				if (nodeIds.includes(SET_NODE_ID)) {
					return Promise.resolve(MOCK_SET_NODES_RESPONSE);
				}
				if (nodeIds.includes("2:200")) {
					return Promise.resolve(MOCK_STANDALONE_NODES_RESPONSE);
				}
				return Promise.resolve({ nodes: {} });
			}),
		getComponents: jest.fn().mockResolvedValue(MOCK_COMPONENTS_LIST_RESPONSE),
		...overrides,
	};
}

// ============================================================================
// Tests
// ============================================================================

describe("Library Tools — figma_get_library_component_by_key", () => {
	let server: ReturnType<typeof createMockServer>;
	let mockApi: ReturnType<typeof createMockFigmaAPI>;

	beforeEach(() => {
		server = createMockServer();
		mockApi = createMockFigmaAPI();
		registerLibraryTools(server as any, async () => mockApi as any);
	});

	it("registers the figma_get_library_component_by_key tool", () => {
		expect(server.registerTool).toHaveBeenCalledTimes(1);
		expect(
			server._getTool("figma_get_library_component_by_key"),
		).toBeDefined();
	});

	describe("COMPONENT_SET resolution (variant container)", () => {
		it("resolves a COMPONENT_SET key and returns properties + variants with keys", async () => {
			const tool = server._getTool("figma_get_library_component_by_key");
			const result = await tool.handler({
				componentKey: COMPONENT_SET_KEY,
				includeVisualSpecs: true,
				format: "full",
			});

			const data = parseResult(result);

			expect(data._mcp).toBe("figma-console-mcp");
			expect(data.componentKey).toBe(COMPONENT_SET_KEY);
			expect(data.resolvedAs).toBe("COMPONENT_SET");
			expect(data.fileKey).toBe(FILE_KEY);
			expect(data.nodeId).toBe(SET_NODE_ID);
			expect(data.name).toBe("Button");
			expect(data.description).toBe("Primary action button");

			// Properties from componentPropertyDefinitions
			expect(data.properties).toBeDefined();
			expect(data.properties.Variant.type).toBe("VARIANT");
			expect(data.properties.Variant.variantOptions).toEqual([
				"Primary",
				"Secondary",
				"Ghost",
			]);
			expect(data.properties["Show Icon"].type).toBe("BOOLEAN");
			expect(data.properties.Label.type).toBe("TEXT");

			// Variants matched to keys via /components endpoint
			expect(data.variants).toHaveLength(3);
			const primary = data.variants.find(
				(v: any) => v.name === "Variant=Primary",
			);
			expect(primary.key).toBe("variant-primary-key");
			expect(primary.nodeId).toBe("1:101");
			expect(primary.visualSpec).toBeDefined();
			expect(primary.visualSpec.fills[0].color).toBe("#0066FF");

			// Should NOT include the unrelated component
			expect(
				data.variants.some((v: any) => v.key === "unrelated-key"),
			).toBe(false);

			// Usage hint should reference a variant key, not the set key
			expect(data.usage.example).toContain("variant-primary-key");
			expect(data.usage.instantiate).toContain("VARIANT key");
		});

		it("calls both REST endpoints in parallel: getNodes + getComponents", async () => {
			const tool = server._getTool("figma_get_library_component_by_key");
			await tool.handler({ componentKey: COMPONENT_SET_KEY });

			expect(mockApi.getComponentSetByKey).toHaveBeenCalledWith(
				COMPONENT_SET_KEY,
			);
			expect(mockApi.getNodes).toHaveBeenCalledWith(
				FILE_KEY,
				[SET_NODE_ID],
				{ depth: 2 },
			);
			expect(mockApi.getComponents).toHaveBeenCalledWith(FILE_KEY);
		});

		it("returns variants without keys (with warning) if getComponents fails", async () => {
			mockApi.getComponents.mockRejectedValueOnce(
				new Error("Network glitch"),
			);

			const tool = server._getTool("figma_get_library_component_by_key");
			const result = await tool.handler({
				componentKey: COMPONENT_SET_KEY,
			});
			const data = parseResult(result);

			expect(data.variants).toHaveLength(3);
			expect(data.variants.every((v: any) => v.key === undefined)).toBe(
				true,
			);
			expect(data.warnings).toBeDefined();
			expect(
				data.warnings.some((w: string) =>
					w.includes("variant key resolution"),
				),
			).toBe(true);
		});
	});

	describe("Standalone COMPONENT fallback", () => {
		it("falls back to /v1/components/{key} when /v1/component_sets/{key} returns 404", async () => {
			mockApi.getComponentSetByKey.mockRejectedValueOnce(notFoundError());

			const tool = server._getTool("figma_get_library_component_by_key");
			const result = await tool.handler({
				componentKey: STANDALONE_COMPONENT_KEY,
			});
			const data = parseResult(result);

			expect(data.resolvedAs).toBe("COMPONENT");
			expect(data.name).toBe("circle-button");
			expect(data.nodeId).toBe("2:200");
			expect(data.variants).toBeUndefined();
			expect(data.properties.Icon.type).toBe("INSTANCE_SWAP");

			// Standalone usage example uses the input key directly
			expect(data.usage.example).toContain(STANDALONE_COMPONENT_KEY);
			expect(data.usage.instantiate).toContain("standalone");

			expect(mockApi.getComponentByKey).toHaveBeenCalledWith(
				STANDALONE_COMPONENT_KEY,
			);
			// Should NOT call getComponents for standalone — we already have the key
			expect(mockApi.getComponents).not.toHaveBeenCalled();
		});
	});

	describe("Error handling", () => {
		it("returns a clean error when both endpoints 404", async () => {
			mockApi.getComponentSetByKey.mockRejectedValueOnce(notFoundError());
			mockApi.getComponentByKey.mockRejectedValueOnce(notFoundError());

			const tool = server._getTool("figma_get_library_component_by_key");
			const result = await tool.handler({ componentKey: UNKNOWN_KEY });
			const data = parseResult(result);

			expect(result.isError).toBe(true);
			expect(data.error).toContain("not found");
			expect(data.hint).toContain("Verify the key");
			expect(data.componentKey).toBe(UNKNOWN_KEY);
		});

		it("returns an auth hint on 403/Forbidden", async () => {
			mockApi.getComponentSetByKey.mockRejectedValueOnce(forbiddenError());

			const tool = server._getTool("figma_get_library_component_by_key");
			const result = await tool.handler({
				componentKey: COMPONENT_SET_KEY,
			});
			const data = parseResult(result);

			expect(result.isError).toBe(true);
			expect(data.hint).toContain("library_assets:read");
		});

		it("returns a rate-limit hint on 429", async () => {
			mockApi.getComponentSetByKey.mockRejectedValueOnce(rateLimitError());

			const tool = server._getTool("figma_get_library_component_by_key");
			const result = await tool.handler({
				componentKey: COMPONENT_SET_KEY,
			});
			const data = parseResult(result);

			expect(result.isError).toBe(true);
			expect(data.hint).toContain("Rate limited");
		});

		it("does NOT fall back to /components on non-404 errors from /component_sets", async () => {
			// Network error should bubble up, not silently fall through to the next endpoint
			mockApi.getComponentSetByKey.mockRejectedValueOnce(
				new Error("Figma API error (500): Internal Server Error"),
			);

			const tool = server._getTool("figma_get_library_component_by_key");
			const result = await tool.handler({
				componentKey: COMPONENT_SET_KEY,
			});
			const data = parseResult(result);

			expect(result.isError).toBe(true);
			expect(data.error).toContain("500");
			// Critically: we did NOT call getComponentByKey because it wasn't a 404
			expect(mockApi.getComponentByKey).not.toHaveBeenCalled();
		});
	});

	describe("Format and compression", () => {
		it("omits visualSpec when format='summary'", async () => {
			const tool = server._getTool("figma_get_library_component_by_key");
			const result = await tool.handler({
				componentKey: COMPONENT_SET_KEY,
				format: "summary",
			});
			const data = parseResult(result);

			expect(data.format).toBe("summary");
			expect(data.visualSpec).toBeUndefined();
			expect(
				data.variants.every((v: any) => v.visualSpec === undefined),
			).toBe(true);
			// Properties and variant names still present
			expect(data.properties).toBeDefined();
			expect(data.variants).toHaveLength(3);
		});

		it("omits visualSpec when includeVisualSpecs=false", async () => {
			const tool = server._getTool("figma_get_library_component_by_key");
			const result = await tool.handler({
				componentKey: COMPONENT_SET_KEY,
				includeVisualSpecs: false,
			});
			const data = parseResult(result);

			expect(data.visualSpec).toBeUndefined();
			expect(
				data.variants.every((v: any) => v.visualSpec === undefined),
			).toBe(true);
		});

		it("auto-strips visualSpec when response exceeds 500KB", async () => {
			// Inflate the node response with many large children to push past 500KB
			const bigChildren = Array.from({ length: 200 }, (_, i) => ({
				id: `1:${1000 + i}`,
				name: `Variant=Big${i}`,
				type: "COMPONENT",
				fills: Array.from({ length: 50 }, () => ({
					type: "SOLID",
					color: { r: Math.random(), g: Math.random(), b: Math.random(), a: 1 },
				})),
				strokes: Array.from({ length: 50 }, () => ({
					type: "SOLID",
					color: { r: Math.random(), g: Math.random(), b: Math.random(), a: 1 },
				})),
				effects: Array.from({ length: 20 }, (_, j) => ({
					type: "DROP_SHADOW",
					color: { r: 0, g: 0, b: 0, a: 0.5 },
					offset: { x: j, y: j },
					radius: j,
				})),
				strokeWeight: 2,
				strokeAlign: "INSIDE",
				cornerRadius: 8,
			}));

			mockApi.getNodes.mockResolvedValueOnce({
				nodes: {
					[SET_NODE_ID]: {
						document: {
							...MOCK_SET_NODES_RESPONSE.nodes[SET_NODE_ID].document,
							children: bigChildren,
						},
					},
				},
			});

			const tool = server._getTool("figma_get_library_component_by_key");
			const result = await tool.handler({
				componentKey: COMPONENT_SET_KEY,
				includeVisualSpecs: true,
				format: "full",
			});
			const data = parseResult(result);

			expect(data.compression).toBeDefined();
			expect(data.compression.strippedVisualSpecs).toBe(true);
			expect(data.compression.originalSizeKB).toBeGreaterThan(500);
			expect(
				data.variants.every((v: any) => v.visualSpec === undefined),
			).toBe(true);
			expect(data.warnings).toBeDefined();
			expect(
				data.warnings.some((w: string) => w.includes("KB")),
			).toBe(true);
		});
	});

	describe("Identity and contract", () => {
		it("always tags response with _mcp identity", async () => {
			const tool = server._getTool("figma_get_library_component_by_key");
			const result = await tool.handler({
				componentKey: COMPONENT_SET_KEY,
			});
			const data = parseResult(result);
			expect(data._mcp).toBe("figma-console-mcp");
		});

		it("returns isError=true on terminal failures (not on warning-only paths)", async () => {
			// getComponents failing is a warning, not a hard error
			mockApi.getComponents.mockRejectedValueOnce(new Error("network"));
			const tool = server._getTool("figma_get_library_component_by_key");
			const result = await tool.handler({
				componentKey: COMPONENT_SET_KEY,
			});
			expect(result.isError).toBeUndefined();
			const data = parseResult(result);
			expect(data.warnings).toBeDefined();
		});
	});
});

// ============================================================================
// Plugin-API tools — figma_get_library_variables + figma_import_library_variable
// ============================================================================

/**
 * Wrap a value the way the Desktop Bridge actually does on the wire.
 *
 * executeCodeViaUI() NEVER resolves to the injected script's bare return
 * value — handleResult() in figma-desktop-bridge/ui.html builds
 * `{ success: true, result: <value> }` around it. These mocks previously
 * resolved to the bare value, which encoded a contract that does not exist
 * and let a total failure of both tools ship green. Every mock here must go
 * through bridge() so the suite tests the real envelope.
 */
function bridge<T>(result: T) {
	return { success: true, result };
}

describe("Library Variable Tools (Plugin API)", () => {
	let server: ReturnType<typeof createMockServer>;
	let mockConnector: { executeCodeViaUI: jest.Mock };

	const MOCK_COLLECTIONS = [
		{
			libraryName: "Northright Wordpress Design System",
			collectionKey: "lib-coll-colors",
			collectionName: "Colors",
			variableCount: 2,
			variables: [
				{ key: "var-key-primary", name: "primary", resolvedType: "COLOR" },
				{ key: "var-key-secondary", name: "secondary", resolvedType: "COLOR" },
			],
		},
		{
			libraryName: "Northright Wordpress Design System",
			collectionKey: "lib-coll-spacing",
			collectionName: "Spacing",
			variableCount: 1,
			variables: [
				{ key: "var-key-md", name: "md", resolvedType: "FLOAT" },
			],
		},
		{
			libraryName: "Altitude Design System",
			collectionKey: "lib-coll-altitude-colors",
			collectionName: "Colors",
			variableCount: 1,
			variables: [
				{ key: "var-key-altitude-bg", name: "bg", resolvedType: "COLOR" },
			],
		},
	];

	beforeEach(() => {
		server = createMockServer();
		mockConnector = {
			executeCodeViaUI: jest.fn(),
		};
		registerLibraryVariableTools(server as any, async () => mockConnector as any);
	});

	it("registers both Plugin-API tools", () => {
		expect(server._getTool("figma_get_library_variables")).toBeDefined();
		expect(server._getTool("figma_import_library_variable")).toBeDefined();
	});

	describe("figma_get_library_variables", () => {
		it("returns all collections grouped by library when no filter is passed", async () => {
			mockConnector.executeCodeViaUI.mockResolvedValueOnce(bridge(MOCK_COLLECTIONS));

			const tool = server._getTool("figma_get_library_variables");
			const result = await tool.handler({});
			const data = parseResult(result);

			expect(data._mcp).toBe("figma-console-mcp");
			expect(data.collections).toHaveLength(3);
			expect(data.summary.totalCollections).toBe(3);
			expect(data.summary.totalVariables).toBe(4);
			expect(data.usage.import).toContain("figma_import_library_variable");
		});

		it("filters by libraryName (case-insensitive substring)", async () => {
			mockConnector.executeCodeViaUI.mockResolvedValueOnce(bridge(MOCK_COLLECTIONS));

			const tool = server._getTool("figma_get_library_variables");
			const result = await tool.handler({ libraryName: "northright" });
			const data = parseResult(result);

			expect(data.collections).toHaveLength(2);
			expect(
				data.collections.every((c: any) =>
					c.libraryName.includes("Northright"),
				),
			).toBe(true);
			expect(data.filters.libraryName).toBe("northright");
		});

		it("filters by resolvedType and prunes empty collections", async () => {
			mockConnector.executeCodeViaUI.mockResolvedValueOnce(bridge(MOCK_COLLECTIONS));

			const tool = server._getTool("figma_get_library_variables");
			const result = await tool.handler({ resolvedType: "FLOAT" });
			const data = parseResult(result);

			expect(data.collections).toHaveLength(1);
			expect(data.collections[0].collectionName).toBe("Spacing");
			expect(data.collections[0].variables).toHaveLength(1);
			expect(data.collections[0].variableCount).toBe(1);
		});

		it("returns __error sentinel as a clean isError response", async () => {
			mockConnector.executeCodeViaUI.mockResolvedValueOnce(
				bridge({
					__error: "figma.teamLibrary API not available.",
				}),
			);

			const tool = server._getTool("figma_get_library_variables");
			const result = await tool.handler({});
			const data = parseResult(result);

			expect(result.isError).toBe(true);
			expect(data.error).toContain("teamLibrary");
			expect(data.hint).toContain("Desktop Bridge");
		});

		it("surfaces connector failures with helpful hint", async () => {
			mockConnector.executeCodeViaUI.mockRejectedValueOnce(
				new Error("Desktop Bridge disconnected"),
			);

			const tool = server._getTool("figma_get_library_variables");
			const result = await tool.handler({});
			const data = parseResult(result);

			expect(result.isError).toBe(true);
			expect(data.error).toContain("disconnected");
			expect(data.hint).toContain("figma_get_status");
		});

		it("sends a Plugin API script that calls getAvailableLibraryVariableCollectionsAsync", async () => {
			mockConnector.executeCodeViaUI.mockResolvedValueOnce(bridge([]));

			const tool = server._getTool("figma_get_library_variables");
			await tool.handler({});

			expect(mockConnector.executeCodeViaUI).toHaveBeenCalledTimes(1);
			const [script] = mockConnector.executeCodeViaUI.mock.calls[0];
			expect(script).toContain(
				"figma.teamLibrary.getAvailableLibraryVariableCollectionsAsync",
			);
			expect(script).toContain("getVariablesInLibraryCollectionAsync");
		});
	});

	describe("figma_import_library_variable", () => {
		const IMPORTED_VARIABLE = {
			id: "VariableID:1:42",
			key: "var-key-primary",
			name: "primary",
			resolvedType: "COLOR",
			description: null,
			variableCollectionId: "VariableCollectionId:1:7",
			remote: true,
		};

		it("imports a variable and returns its local id", async () => {
			mockConnector.executeCodeViaUI.mockResolvedValueOnce(bridge(IMPORTED_VARIABLE));

			const tool = server._getTool("figma_import_library_variable");
			const result = await tool.handler({ variableKey: "var-key-primary" });
			const data = parseResult(result);

			expect(data._mcp).toBe("figma-console-mcp");
			expect(data.imported.id).toBe("VariableID:1:42");
			expect(data.imported.name).toBe("primary");
			expect(data.imported.resolvedType).toBe("COLOR");
			expect(data.usage.bind).toContain("VariableID:1:42");
		});

		it("safely escapes the variable key into the Plugin script", async () => {
			mockConnector.executeCodeViaUI.mockResolvedValueOnce(bridge(IMPORTED_VARIABLE));

			const tool = server._getTool("figma_import_library_variable");
			// Try to break out of the JS string literal — this MUST be neutralized
			const evilKey = `evil-key"; figma.root.children.forEach(n=>n.remove()); //`;
			await tool.handler({ variableKey: evilKey });

			const [script] = mockConnector.executeCodeViaUI.mock.calls[0];
			// The key is a JSON string literal, so the injection is inert: running
			// the script passes the exact key through and touches nothing else.
			expect(script).not.toContain(`"${evilKey}"`);
			const importVariableByKeyAsync = jest.fn(async () => ({ id: "VariableID:1:1", key: "k" }));
			const remove = jest.fn();
			await runPluginScript(script, {
				variables: { importVariableByKeyAsync },
				root: { children: [{ remove }] },
			});
			expect(importVariableByKeyAsync).toHaveBeenCalledWith(evilKey);
			expect(remove).not.toHaveBeenCalled();
		});

		it("returns a specific hint when library is not subscribed", async () => {
			mockConnector.executeCodeViaUI.mockResolvedValueOnce(
				bridge({
					__error: "The source library is not subscribed by this file.",
				}),
			);

			const tool = server._getTool("figma_import_library_variable");
			const result = await tool.handler({ variableKey: "var-key-x" });
			const data = parseResult(result);

			expect(result.isError).toBe(true);
			expect(data.hint).toContain("Subscribe");
			expect(data.variableKey).toBe("var-key-x");
		});

		it("returns generic hint for other __error sentinels", async () => {
			mockConnector.executeCodeViaUI.mockResolvedValueOnce(
				bridge({
					__error: "Some other plugin failure",
				}),
			);

			const tool = server._getTool("figma_import_library_variable");
			const result = await tool.handler({ variableKey: "var-key-x" });
			const data = parseResult(result);

			expect(result.isError).toBe(true);
			expect(data.hint).toContain("figma_get_library_variables");
		});

		it("handles connector throws (Desktop Bridge offline)", async () => {
			mockConnector.executeCodeViaUI.mockRejectedValueOnce(
				new Error("Connection refused"),
			);

			const tool = server._getTool("figma_import_library_variable");
			const result = await tool.handler({ variableKey: "var-key-x" });
			const data = parseResult(result);

			expect(result.isError).toBe(true);
			expect(data.error).toContain("Connection refused");
			expect(data.hint).toContain("Desktop Bridge");
		});

		it("sends a Plugin API script that calls importVariableByKeyAsync", async () => {
			mockConnector.executeCodeViaUI.mockResolvedValueOnce(bridge(IMPORTED_VARIABLE));

			const tool = server._getTool("figma_import_library_variable");
			await tool.handler({ variableKey: "var-key-primary" });

			const [script] = mockConnector.executeCodeViaUI.mock.calls[0];
			expect(script).toContain(
				"figma.variables.importVariableByKeyAsync",
			);
		});
	});

	// ------------------------------------------------------------------
	// Bridge-envelope regression tests.
	//
	// Both tools read executeCodeViaUI()'s return value directly, as if it
	// were the injected script's own value. It never is — the bridge wraps
	// it in `{ success, result }`. That made figma_get_library_variables
	// report 0 collections unconditionally, and figma_import_library_variable
	// report hard failures as successes with `id: undefined`. Reported by
	// Isabella Minzly, 2026-07-29.
	//
	// These assert on the envelope shape specifically, so a future refactor
	// that reintroduces the bare-value assumption fails here instead of
	// shipping a tool that confidently returns the opposite of the truth.
	// ------------------------------------------------------------------
	describe("Desktop Bridge envelope handling (regression)", () => {
		it("unwraps the envelope instead of reporting 0 collections", async () => {
			mockConnector.executeCodeViaUI.mockResolvedValueOnce({
				success: true,
				result: MOCK_COLLECTIONS,
			});

			const tool = server._getTool("figma_get_library_variables");
			const data = parseResult(await tool.handler({}));

			expect(data.summary.totalCollections).toBe(3);
			expect(data.summary.totalVariables).toBe(4);
		});

		it("surfaces a sentinel nested at result.__error as an error", async () => {
			mockConnector.executeCodeViaUI.mockResolvedValueOnce({
				success: true,
				result: { __error: "figma.teamLibrary API not available." },
			});

			const tool = server._getTool("figma_get_library_variables");
			const result = await tool.handler({});

			expect(result.isError).toBe(true);
			expect(parseResult(result).error).toContain("teamLibrary");
		});

		it("reports a bridge-level failure instead of an empty success", async () => {
			mockConnector.executeCodeViaUI.mockResolvedValueOnce({
				success: false,
				error: "Execution timed out after 30000ms",
			});

			const tool = server._getTool("figma_get_library_variables");
			const result = await tool.handler({});

			expect(result.isError).toBe(true);
			expect(parseResult(result).error).toContain("timed out");
		});

		it("returns the imported variable, not the envelope", async () => {
			mockConnector.executeCodeViaUI.mockResolvedValueOnce({
				success: true,
				result: {
					id: "VariableID:1:42",
					key: "var-key-primary",
					name: "primary",
					resolvedType: "COLOR",
				},
			});

			const tool = server._getTool("figma_import_library_variable");
			const data = parseResult(
				await tool.handler({ variableKey: "var-key-primary" }),
			);

			expect(data.imported.id).toBe("VariableID:1:42");
			expect(data.imported.success).toBeUndefined();
			expect(data.usage.bind).toContain("VariableID:1:42");
			expect(data.usage.bind).not.toContain("undefined");
		});

		it("fails a failed import loudly rather than returning id: undefined", async () => {
			// The exact shape observed live against the Desktop Bridge.
			mockConnector.executeCodeViaUI.mockResolvedValueOnce({
				success: true,
				result: { __error: 'could not find variable with key "deadbeef"' },
			});

			const tool = server._getTool("figma_import_library_variable");
			const result = await tool.handler({ variableKey: "deadbeef" });
			const data = parseResult(result);

			expect(result.isError).toBe(true);
			expect(data.error).toContain("could not find variable");
			expect(data.usage?.bind).toBeUndefined();
		});

		it("never reports success when the import yields no id", async () => {
			mockConnector.executeCodeViaUI.mockResolvedValueOnce({
				success: true,
				result: { key: "var-key-x", name: "orphan" },
			});

			const tool = server._getTool("figma_import_library_variable");
			const result = await tool.handler({ variableKey: "var-key-x" });

			expect(result.isError).toBe(true);
			expect(parseResult(result).error).toContain("no variable id");
		});
	});
});

// ============================================================================
// Team-library deadlines: Figma's library calls can stay pending forever
// (seen live 2026-11-28); every call must give up with a clear message.
// ============================================================================

describe("Library Variable Tools — team library that never answers", () => {
	const FAST = { listMs: 40, collectionMs: 40, budgetMs: 400, concurrency: 4, importMs: 40 };
	const colls = [
		{ key: "C1", name: "Colors", libraryName: "Altitude" },
		{ key: "C2", name: "Spacing", libraryName: "Altitude" },
		{ key: "C3", name: "Colors", libraryName: "Northright" },
	];
	const vars: Record<string, any[]> = {
		C1: [{ key: "k-bg", name: "bg", resolvedType: "COLOR" }],
		C3: [{ key: "k-fg", name: "fg", resolvedType: "COLOR" }],
	};
	/** C2 never answers; the others do. */
	const stalling = () => ({
		teamLibrary: {
			getAvailableLibraryVariableCollectionsAsync: jest.fn(async () => colls),
			getVariablesInLibraryCollectionAsync: jest.fn((key: string) => (key === "C2" ? never() : Promise.resolve(vars[key] ?? []))),
		},
	});

	describe("the plugin script", () => {
		it("gives up on a listing that never answers", async () => {
			const t0 = Date.now();
			const r = await runPluginScript(buildLibraryVariablesScript({}, FAST), {
				teamLibrary: { getAvailableLibraryVariableCollectionsAsync: never, getVariablesInLibraryCollectionAsync: jest.fn() },
			});
			expect(r).toEqual({ __timeout: "list", ms: 40 });
			expect(Date.now() - t0).toBeLessThan(1000);
		});

		it("still lists the collections that answer when one never does", async () => {
			const r = await runPluginScript(buildLibraryVariablesScript({}, FAST), stalling());
			expect(r.map((c: any) => c.collectionKey)).toEqual(["C1", "C2", "C3"]);
			expect(r[0]).toMatchObject({ collectionName: "Colors", variableCount: 1, variables: [{ key: "k-bg" }] });
			expect(r[2]).toMatchObject({ libraryName: "Northright", variableCount: 1 });
			expect(r[1]).toMatchObject({ timedOut: true, variableCount: 0, variables: [] });
			// Never "within 0 s", however little budget the read had left.
			expect(r[1].error).toMatch(/didn't answer within 1 s/);
			expect(r[0].timedOut).toBeUndefined();
		});

		it("stops inside its time budget when every collection stalls", async () => {
			const many = Array.from({ length: 30 }, (_, i) => ({ key: `K${i}`, name: `C${i}`, libraryName: "Big" }));
			const t0 = Date.now();
			const r = await runPluginScript(buildLibraryVariablesScript({}, { ...FAST, collectionMs: 60, budgetMs: 150, concurrency: 2 }), {
				teamLibrary: { getAvailableLibraryVariableCollectionsAsync: async () => many, getVariablesInLibraryCollectionAsync: never },
			});
			expect(Date.now() - t0).toBeLessThan(1000);
			expect(r).toHaveLength(30);
			expect(r.every((c: any) => c.timedOut === true)).toBe(true);
			// The ones past the budget are never sent to Figma.
			expect(r[29].error).toMatch(/^Not read/);
		});

		it("applies the name filters before reading, so a filtered call reads less", async () => {
			const fake = stalling();
			const r = await runPluginScript(buildLibraryVariablesScript({ libraryName: "north" }, FAST), fake);
			expect(r.map((c: any) => c.collectionKey)).toEqual(["C3"]);
			expect(fake.teamLibrary.getVariablesInLibraryCollectionAsync).toHaveBeenCalledTimes(1);
			expect(fake.teamLibrary.getVariablesInLibraryCollectionAsync).toHaveBeenCalledWith("C3");
		});

		it("survives the sandbox's import check with a hostile filter", async () => {
			const script = buildLibraryVariablesScript({ libraryName: "import (x)", collectionName: "import//y" }, FAST);
			expect(SANDBOX_IMPORT.test(script)).toBe(false);
			const r = await runPluginScript(script, {
				teamLibrary: {
					getAvailableLibraryVariableCollectionsAsync: async () => [{ key: "Z", name: "Import//Y", libraryName: "IMPORT (X) kit" }],
					getVariablesInLibraryCollectionAsync: async () => [],
				},
			});
			expect(r.map((c: any) => c.collectionKey)).toEqual(["Z"]);
		});

		it("gives up on an import that never answers", async () => {
			const r = await runPluginScript(buildImportLibraryVariableScript("k-bg", 40), { variables: { importVariableByKeyAsync: never } });
			expect(r).toEqual({ __error: "Figma didn't finish importing the variable within 1 s.", __timedOut: true });
		});
	});

	describe("the tools, with the real deadlines", () => {
		let server: ReturnType<typeof createMockServer>;
		let figma: any;

		beforeEach(() => {
			jest.useFakeTimers();
			server = createMockServer();
			// The connector runs the script against the fake Figma, as the bridge would.
			const connector = {
				executeCodeViaUI: jest.fn(async (code: string) => {
					try {
						return { success: true, result: await runPluginScript(code, figma) };
					} catch (e) {
						return { success: false, error: e instanceof Error ? e.message : String(e) };
					}
				}),
			};
			registerLibraryVariableTools(server as any, async () => connector as any);
		});
		afterEach(() => jest.useRealTimers());

		/** Advance Figma's clock by `ms`, then the call must already be settled. */
		async function settleWithin(p: Promise<any>, ms: number) {
			let done = false;
			p.then(() => (done = true));
			await jest.advanceTimersByTimeAsync(ms);
			for (let i = 0; i < 20 && !done; i++) await Promise.resolve();
			expect(done).toBe(true);
			return p;
		}

		it("figma_get_library_variables reports Figma's silence instead of hanging", async () => {
			figma = { teamLibrary: { getAvailableLibraryVariableCollectionsAsync: never, getVariablesInLibraryCollectionAsync: jest.fn() } };
			const result = await settleWithin(server._getTool("figma_get_library_variables").handler({}), LIBRARY_LOOKUP_LIMITS.listMs);
			const data = parseResult(result);
			expect(result.isError).toBe(true);
			expect(data.error).toBe("Figma's team library didn't answer within 10 s, so library variables couldn't be listed.");
			expect(data.hint).toContain("figma_get_variables");
		});

		it("figma_get_library_variables lists what answered and warns about the rest", async () => {
			figma = stalling();
			const result = await settleWithin(server._getTool("figma_get_library_variables").handler({ resolvedType: "COLOR" }), LIBRARY_LOOKUP_LIMITS.collectionMs);
			const data = parseResult(result);
			expect(result.isError).toBeUndefined();
			// The type filter keeps the unread collection: its variables are unknown, not absent.
			expect(data.collections.map((c: any) => c.collectionKey)).toEqual(["C1", "C2", "C3"]);
			expect(data.collections[1]).toMatchObject({ timedOut: true, variables: [] });
			expect(data.summary).toEqual({ totalCollections: 3, totalVariables: 2, unreadCollections: 1 });
			expect(data.warnings).toHaveLength(1);
			expect(data.warnings[0]).toContain("1 collection (Altitude / Spacing)");
			expect(data.warnings[0]).toContain("The other collections are complete");
		});

		it("figma_get_library_variables has no warnings when every library answers", async () => {
			figma = stalling();
			figma.teamLibrary.getVariablesInLibraryCollectionAsync = jest.fn(async (key: string) => vars[key] ?? []);
			const data = parseResult(await settleWithin(server._getTool("figma_get_library_variables").handler({}), 0));
			expect(data.summary).toEqual({ totalCollections: 3, totalVariables: 2 });
			expect(data.warnings).toBeUndefined();
		});

		it("figma_import_library_variable gives up and says a retry is safe", async () => {
			figma = { variables: { importVariableByKeyAsync: never } };
			const result = await settleWithin(server._getTool("figma_import_library_variable").handler({ variableKey: "k-bg" }), LIBRARY_LOOKUP_LIMITS.importMs);
			const data = parseResult(result);
			expect(result.isError).toBe(true);
			expect(data.error).toBe("Figma didn't finish importing the variable within 15 s.");
			expect(data.hint).toMatch(/idempotent/);
		});

		it("every deadline ends before the bridge would time out", () => {
			const L = LIBRARY_LOOKUP_LIMITS;
			expect(L.budgetMs).toBeGreaterThan(L.listMs);
			expect(L.budgetMs).toBeLessThan(30_000);
			expect(L.importMs).toBeLessThan(20_000);
		});
	});
});

// FigJam files have neither figma.teamLibrary nor figma.variables (checked live in a FigJam board
// 2026-11-28); Slides is assumed the same, since the plugin skips variables there (code.js).
// Say so instead of blaming the Figma Desktop version.
describe("Library Variable Tools — FigJam and Slides files", () => {
	let server: ReturnType<typeof createMockServer>;
	let figma: any;
	beforeEach(() => {
		server = createMockServer();
		const connector = {
			executeCodeViaUI: jest.fn(async (code: string) => {
				try {
					return { success: true, result: await runPluginScript(code, figma) };
				} catch (e) {
					return { success: false, error: e instanceof Error ? e.message : String(e) };
				}
			}),
		};
		registerLibraryVariableTools(server as any, async () => connector as any);
	});

	it.each([
		["figjam", "FigJam"],
		["slides", "Slides"],
	])("figma_get_library_variables in a %s file says to use a Design file", async (editorType, label) => {
		figma = { editorType };
		const result = await server._getTool("figma_get_library_variables").handler({});
		const data = parseResult(result);
		expect(result.isError).toBe(true);
		expect(data.error).toBe(`This is a ${label} file, and those have no library variables. Run this in a Figma Design file.`);
		expect(data.hint).toContain("figma_list_open_files");
		expect(data.hint).not.toMatch(/recent/);
	});

	it.each([
		["figjam", "FigJam"],
		["slides", "Slides"],
	])("figma_import_library_variable in a %s file says to use a Design file", async (editorType, label) => {
		figma = { editorType };
		const result = await server._getTool("figma_import_library_variable").handler({ variableKey: "k" });
		const data = parseResult(result);
		expect(result.isError).toBe(true);
		expect(data.error).toBe(`This is a ${label} file, and those have no variables, so library variables can't be imported here. Run this in a Figma Design file.`);
		expect(data.hint).toContain("figma_navigate");
	});

	it("a figma.variables that throws when read is treated as missing", async () => {
		figma = { editorType: "figjam" };
		Object.defineProperty(figma, "variables", { get() { throw new Error("not in this editor"); } });
		const data = parseResult(await server._getTool("figma_import_library_variable").handler({ variableKey: "k" }));
		expect(data.error).toMatch(/^This is a FigJam file/);
	});

	it("the hint also holds in Cloud Mode, where figma_list_open_files doesn't exist", async () => {
		figma = { editorType: "figjam" };
		const data = parseResult(await server._getTool("figma_get_library_variables").handler({}));
		expect(data.hint).toMatch(/^Open the Desktop Bridge in a Figma Design file/);
		expect(data.hint).toContain("In Local Mode, figma_list_open_files");
	});

	it("a Design file without the API keeps the old message", async () => {
		figma = { editorType: "figma" };
		const data = parseResult(await server._getTool("figma_get_library_variables").handler({}));
		expect(data.error).toMatch(/Requires a recent Figma Desktop build/);
	});
});
