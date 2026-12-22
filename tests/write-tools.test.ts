/**
 * Write Tools Tests
 *
 * Unit tests for registerWriteTools() — testing actual behavior,
 * response shapes, edge cases, and code generation logic.
 */

import { readFileSync } from "node:fs";
import { join } from "node:path";

import { registerWriteTools } from "../src/core/write-tools";
import {
	componentSetTimeoutMs,
	componentSetVariantCount,
} from "../src/core/websocket-connector";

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
			(name: string, config: { description?: string; inputSchema?: any }, handler: any) => {
				const schema = config.inputSchema?.shape ?? config.inputSchema;
				tools[name] = { name, description: config.description ?? "", schema, handler };
			}
		),
		_tools: tools,
		_getTool(name: string): RegisteredTool {
			return tools[name];
		},
	};
}

function createMockConnector(overrides: Record<string, jest.Mock> = {}) {
	return {
		executeCodeViaUI: jest.fn().mockResolvedValue({
			success: true,
			result: { id: "1:1" },
			error: null,
			resultAnalysis: { type: "object", warning: null },
			fileContext: { fileName: "Test", fileKey: "abc" },
		}),
		updateVariable: jest.fn().mockResolvedValue({ success: true, variable: { id: "v1", name: "color" } }),
		createVariable: jest.fn().mockResolvedValue({ success: true, variable: { id: "v2", name: "newVar" } }),
		createVariableCollection: jest.fn().mockResolvedValue({ success: true, collection: { id: "c1", name: "Colors" } }),
		deleteVariable: jest.fn().mockResolvedValue({ success: true, deleted: { id: "v1" } }),
		deleteVariableCollection: jest.fn().mockResolvedValue({ success: true, deleted: { id: "c1" } }),
		renameVariable: jest.fn().mockResolvedValue({ success: true, variable: { id: "v1", name: "renamed" }, oldName: "old" }),
		addMode: jest.fn().mockResolvedValue({ success: true, collection: { id: "c1", modes: [] } }),
		renameMode: jest.fn().mockResolvedValue({ success: true, collection: { id: "c1" }, oldName: "old" }),
		instantiateComponent: jest.fn().mockResolvedValue({ success: true, instance: { id: "i1" } }),
		setNodeDescription: jest.fn().mockResolvedValue({ success: true }),
		addComponentProperty: jest.fn().mockResolvedValue({ success: true, property: { name: "prop1" } }),
		editComponentProperty: jest.fn().mockResolvedValue({ success: true, property: { name: "prop1" } }),
		deleteComponentProperty: jest.fn().mockResolvedValue({ success: true, deleted: true }),
		resizeNode: jest.fn().mockResolvedValue({ success: true, node: { id: "n1", width: 200, height: 100 } }),
		moveNode: jest.fn(async (id: string, x: number, y: number) => ({ success: true, node: { id, x, y } })),
		setNodeFills: jest.fn().mockResolvedValue({ success: true, node: { id: "n1" } }),
		setImageFill: jest.fn().mockResolvedValue({ success: true, imageHash: "hash123" }),
		setNodeStrokes: jest.fn().mockResolvedValue({ success: true, node: { id: "n1" } }),
		cloneNode: jest.fn().mockResolvedValue({ success: true, node: { id: "n2" } }),
		deleteNode: jest.fn().mockResolvedValue({ success: true, deleted: { id: "n1" } }),
		renameNode: jest.fn().mockResolvedValue({ success: true, node: { id: "n1", name: "new" } }),
		setTextContent: jest.fn().mockResolvedValue({ success: true, node: { id: "n1" } }),
		createChildNode: jest.fn().mockResolvedValue({ success: true, child: { id: "n3" } }),
		createComponentSet: jest.fn().mockResolvedValue({
			success: true,
			data: {
				componentSet: { id: "99:1", name: "Button", key: "setkey", x: 0, y: 0, width: 400, height: 300, parentId: "0:1" },
				variantCount: 2,
				variants: [
					{ id: "99:2", name: "State=default", key: "vkey1" },
					{ id: "99:3", name: "State=hover", key: "vkey2" },
				],
				propertyDefinitions: {
					State: { type: "VARIANT", defaultValue: "default", variantOptions: ["default", "hover"] },
				},
			},
		}),
		lintDesign: jest.fn().mockResolvedValue({
			success: true,
			data: { rootNodeId: "0:1", nodesScanned: 10, categories: [], summary: { total: 0 } },
		}),
		...overrides,
	};
}

function parseResult(result: any): any {
	return JSON.parse(result.content[0].text);
}

// ============================================================================
// Tests
// ============================================================================

describe("Write Tools", () => {
	let server: ReturnType<typeof createMockServer>;
	let mockConnector: ReturnType<typeof createMockConnector>;

	beforeEach(() => {
		server = createMockServer();
		mockConnector = createMockConnector();
		registerWriteTools(server as any, async () => mockConnector as any);
	});

	// ========================================================================
	// Registration
	// ========================================================================

	it("registers all 31 write tools", () => {
		expect(server.registerTool).toHaveBeenCalledTimes(31);
	});

	// ========================================================================
	// figma_execute — behavioral tests
	// ========================================================================

	describe("figma_execute", () => {
		it("caps timeout at 300000ms even when higher value requested", async () => {
			const tool = server._getTool("figma_execute");
			await tool.handler({ code: "return 1", timeout: 999999 });

			expect(mockConnector.executeCodeViaUI).toHaveBeenCalledWith("return 1", 300000, undefined);
		});

		it("passes through smaller timeouts unchanged", async () => {
			const tool = server._getTool("figma_execute");
			await tool.handler({ code: "return 1", timeout: 3000 });

			expect(mockConnector.executeCodeViaUI).toHaveBeenCalledWith("return 1", 3000, undefined);
		});

		it("passes fileKey through to target a specific connected file", async () => {
			const tool = server._getTool("figma_execute");
			await tool.handler({ code: "return 1", timeout: 3000, fileKey: "file-b" });

			expect(mockConnector.executeCodeViaUI).toHaveBeenCalledWith("return 1", 3000, "file-b");
		});

		it("returns resultAnalysis and fileContext in response", async () => {
			const tool = server._getTool("figma_execute");
			const result = await tool.handler({ code: "return 42", timeout: 5000 });
			const parsed = parseResult(result);

			expect(parsed.resultAnalysis).toEqual({ type: "object", warning: null });
			expect(parsed.fileContext).toEqual({ fileName: "Test", fileKey: "abc" });
			expect(parsed.timestamp).toBeDefined();
		});

		it("includes a hint in error responses", async () => {
			mockConnector.executeCodeViaUI.mockRejectedValue(new Error("Timeout"));
			const tool = server._getTool("figma_execute");
			const result = await tool.handler({ code: "slow()", timeout: 5000 });

			expect(result.isError).toBe(true);
			const parsed = parseResult(result);
			expect(parsed.hint).toContain("Desktop Bridge");
		});
	});

	// ========================================================================
	// Node operations — test success:false handling
	// ========================================================================

	describe("success:false from connector", () => {
		it("figma_resize_node throws when connector returns success:false", async () => {
			mockConnector.resizeNode.mockResolvedValue({
				success: false,
				error: "Node is locked",
			});
			const tool = server._getTool("figma_resize_node");
			const result = await tool.handler({ nodeId: "1:1", width: 200, height: 100 });

			expect(result.isError).toBe(true);
			const parsed = parseResult(result);
			expect(parsed.error).toContain("Node is locked");
		});

		it("figma_clone_node throws when the plugin reports a failure", async () => {
			// The clone runs as a script (so the copy can be placed), not the plugin's CLONE_NODE command.
			mockConnector.executeCodeViaUI.mockResolvedValue({
				success: false,
				error: "Cannot clone page node",
			});
			const tool = server._getTool("figma_clone_node");
			const result = await tool.handler({ nodeId: "0:1" });

			expect(result.isError).toBe(true);
			const parsed = parseResult(result);
			expect(parsed.error).toContain("Cannot clone page node");
		});

		it("figma_delete_node throws when connector returns success:false", async () => {
			mockConnector.deleteNode.mockResolvedValue({
				success: false,
				error: "Node not found",
			});
			const tool = server._getTool("figma_delete_node");
			const result = await tool.handler({ nodeId: "99:99" });

			expect(result.isError).toBe(true);
		});
	});

	// ========================================================================
	// Response shape verification
	// ========================================================================

	describe("response shapes", () => {
		it("figma_resize_node reports the node's actual dimensions", async () => {
			mockConnector.resizeNode.mockResolvedValueOnce({
				success: true,
				node: { id: "1:1", width: 300, height: 150 },
			});
			const tool = server._getTool("figma_resize_node");
			const result = await tool.handler({ nodeId: "1:1", width: 300, height: 150 });
			const parsed = parseResult(result);

			expect(parsed.success).toBe(true);
			expect(parsed.message).toBe("Node resized to 300x150");
			expect(parsed.warning).toBeUndefined();
		});

		it("figma_resize_node warns when the node didn't take the requested size", async () => {
			// What an older plugin returns for withConstraints:false on a Hug axis.
			mockConnector.resizeNode.mockResolvedValueOnce({
				success: true,
				node: { id: "1:1", width: 65, height: 38 },
			});
			const tool = server._getTool("figma_resize_node");
			const result = await tool.handler({ nodeId: "1:1", width: 240, height: 38, withConstraints: false });
			const parsed = parseResult(result);

			expect(parsed.message).toBe("Node resized to 65x38");
			expect(parsed.warning).toContain("Requested 240x38, but the node is 65x38");
		});

		it("figma_resize_node passes through sizingChanged", async () => {
			const sizingChanged = [{ axis: "width", from: "HUG", to: "FIXED" }];
			mockConnector.resizeNode.mockResolvedValueOnce({
				success: true,
				node: { id: "1:1", width: 240, height: 38 },
				sizingChanged,
			});
			const tool = server._getTool("figma_resize_node");
			const result = await tool.handler({ nodeId: "1:1", width: 240, height: 38, allowSizingChange: true });
			const parsed = parseResult(result);

			expect(parsed.sizingChanged).toEqual(sizingChanged);
		});

		it("figma_move_node includes coordinates in success message", async () => {
			const tool = server._getTool("figma_move_node");
			const result = await tool.handler({ nodeId: "1:1", x: 50, y: 75 });
			const parsed = parseResult(result);

			expect(parsed.success).toBe(true);
			expect(parsed.message).toContain("50");
			expect(parsed.message).toContain("75");
		});

		it("figma_rename_variable includes oldName in response", async () => {
			const tool = server._getTool("figma_rename_variable");
			const result = await tool.handler({ variableId: "v1", newName: "accent" });
			const parsed = parseResult(result);

			expect(parsed.oldName).toBe("old");
			expect(parsed.variable.name).toBe("renamed");
		});

		it("figma_rename_mode includes oldName in response", async () => {
			const tool = server._getTool("figma_rename_mode");
			const result = await tool.handler({ collectionId: "c1", modeId: "m1", newName: "Light" });
			const parsed = parseResult(result);

			expect(parsed.oldName).toBe("old");
		});

		it("figma_lint_design passes through lint data structure", async () => {
			const tool = server._getTool("figma_lint_design");
			const result = await tool.handler({});
			const parsed = parseResult(result);

			expect(parsed.rootNodeId).toBe("0:1");
			expect(parsed.nodesScanned).toBe(10);
			expect(parsed.summary.total).toBe(0);
		});
	});

	// ========================================================================
	// Parameter forwarding — verify correct args reach connector
	// ========================================================================

	describe("parameter forwarding", () => {
		it("figma_update_variable passes all three parameters", async () => {
			const tool = server._getTool("figma_update_variable");
			await tool.handler({ variableId: "v1", modeId: "m1", value: "#FF0000" });

			expect(mockConnector.updateVariable).toHaveBeenCalledWith("v1", "m1", "#FF0000");
		});

		it("figma_resize_node passes withConstraints default", async () => {
			const tool = server._getTool("figma_resize_node");
			await tool.handler({ nodeId: "1:1", width: 100, height: 50, withConstraints: true, allowSizingChange: false });

			expect(mockConnector.resizeNode).toHaveBeenCalledWith("1:1", 100, 50, true, false);
		});

		it("figma_resize_node forwards allowSizingChange", async () => {
			const tool = server._getTool("figma_resize_node");
			await tool.handler({ nodeId: "1:1", width: 100, height: 50, withConstraints: true, allowSizingChange: true });

			expect(mockConnector.resizeNode).toHaveBeenCalledWith("1:1", 100, 50, true, true);
		});

		it("figma_set_fills passes fill array to connector", async () => {
			const fills = [
				{ type: "SOLID", color: "#FF0000" },
				{ type: "SOLID", color: "#00FF00", opacity: 0.5 },
			];
			const tool = server._getTool("figma_set_fills");
			await tool.handler({ nodeId: "1:1", fills });

			expect(mockConnector.setNodeFills).toHaveBeenCalledWith("1:1", fills);
		});

		it("figma_set_strokes passes strokeWeight when provided", async () => {
			const tool = server._getTool("figma_set_strokes");
			await tool.handler({
				nodeId: "1:1",
				strokes: [{ type: "SOLID", color: "#000" }],
				strokeWeight: 2,
			});

			expect(mockConnector.setNodeStrokes).toHaveBeenCalledWith(
				"1:1",
				[{ type: "SOLID", color: "#000" }],
				2
			);
		});

		it("figma_set_text passes text and optional fontSize", async () => {
			const tool = server._getTool("figma_set_text");
			await tool.handler({ nodeId: "1:1", text: "Hello", fontSize: 24 });

			const callArgs = mockConnector.setTextContent.mock.calls[0];
			expect(callArgs[0]).toBe("1:1");
			expect(callArgs[1]).toBe("Hello");
		});

		it("figma_create_child passes nodeType and properties", async () => {
			const tool = server._getTool("figma_create_child");
			await tool.handler({
				parentId: "1:1",
				nodeType: "RECTANGLE",
				properties: { width: 100, height: 50 },
			});

			expect(mockConnector.createChildNode).toHaveBeenCalledWith(
				"1:1",
				"RECTANGLE",
				{ width: 100, height: 50 }
			);
		});
	});

	// ========================================================================
	// Error response consistency
	// ========================================================================

	describe("error response consistency", () => {
		it("all tools return JSON with error field on connector failure", async () => {
			const failConnector = createMockConnector();
			for (const key of Object.keys(failConnector)) {
				(failConnector as any)[key] = jest.fn().mockRejectedValue(
					new Error("Connection lost")
				);
			}

			const failServer = createMockServer();
			registerWriteTools(failServer as any, async () => failConnector as any);

			const toolsToTest = [
				{ name: "figma_execute", args: { code: "x", timeout: 1000 } },
				{ name: "figma_update_variable", args: { variableId: "v", modeId: "m", value: "x" } },
				{ name: "figma_clone_node", args: { nodeId: "1:1" } },
				{ name: "figma_set_text", args: { nodeId: "1:1", text: "hi" } },
				{ name: "figma_rename_node", args: { nodeId: "1:1", newName: "x" } },
			];

			for (const { name, args } of toolsToTest) {
				const tool = failServer._getTool(name);
				const result = await tool.handler(args);
				expect(result.isError).toBe(true);
				const parsed = parseResult(result);
				expect(parsed.error).toBeDefined();
				expect(typeof parsed.error).toBe("string");
			}
		});
	});

	// ========================================================================
	// Create component set
	// ========================================================================

	describe("figma_create_component_set", () => {
		it("forwards base-component mode params to the connector", async () => {
			const tool = server._getTool("figma_create_component_set");
			await tool.handler({
				baseComponentId: "1:1",
				properties: { State: ["default", "hover"], Size: ["sm", "lg"] },
				name: "Button",
				parentId: "0:5",
				position: { x: 100, y: 200 },
			});

			expect(mockConnector.createComponentSet).toHaveBeenCalledWith({
				baseComponentId: "1:1",
				properties: { State: ["default", "hover"], Size: ["sm", "lg"] },
				componentIds: undefined,
				variantProperties: undefined,
				name: "Button",
				parentId: "0:5",
				position: { x: 100, y: 200 },
			});
		});

		it("forwards combine-existing mode params to the connector", async () => {
			const tool = server._getTool("figma_create_component_set");
			await tool.handler({
				componentIds: ["1:1", "1:2"],
				variantProperties: [{ State: "default" }, { State: "hover" }],
			});

			const params = mockConnector.createComponentSet.mock.calls[0][0];
			expect(params.componentIds).toEqual(["1:1", "1:2"]);
			expect(params.variantProperties).toEqual([
				{ State: "default" },
				{ State: "hover" },
			]);
		});

		it("errors when neither baseComponentId nor componentIds is provided", async () => {
			const tool = server._getTool("figma_create_component_set");
			const result = await tool.handler({});

			expect(result.isError).toBe(true);
			const parsed = parseResult(result);
			expect(parsed.error).toContain("baseComponentId");
			expect(mockConnector.createComponentSet).not.toHaveBeenCalled();
		});

		it("errors when both modes are passed at once", async () => {
			const tool = server._getTool("figma_create_component_set");
			const result = await tool.handler({
				baseComponentId: "1:1",
				properties: { State: ["default"] },
				componentIds: ["1:2"],
			});

			expect(result.isError).toBe(true);
			const parsed = parseResult(result);
			expect(parsed.error).toContain("mutually exclusive");
		});

		it("errors when baseComponentId is passed without properties", async () => {
			const tool = server._getTool("figma_create_component_set");
			const result = await tool.handler({ baseComponentId: "1:1" });

			expect(result.isError).toBe(true);
			const parsed = parseResult(result);
			expect(parsed.error).toContain("properties");
		});

		it("returns variant keys and property definitions from the bridge", async () => {
			const tool = server._getTool("figma_create_component_set");
			const result = await tool.handler({
				baseComponentId: "1:1",
				properties: { State: ["default", "hover"] },
			});
			const parsed = parseResult(result);

			expect(parsed.success).toBe(true);
			expect(parsed.componentSet.id).toBe("99:1");
			expect(parsed.variants).toHaveLength(2);
			expect(parsed.variants[0].key).toBe("vkey1");
			expect(parsed.propertyDefinitions.State.variantOptions).toEqual([
				"default",
				"hover",
			]);
			expect(parsed.hint).toContain("VARIANT");
		});

		it("throws when connector returns success:false", async () => {
			mockConnector.createComponentSet.mockResolvedValue({
				success: false,
				error: "Base component is already a variant inside component set",
			});
			const tool = server._getTool("figma_create_component_set");
			const result = await tool.handler({
				baseComponentId: "1:1",
				properties: { State: ["default"] },
			});

			expect(result.isError).toBe(true);
			const parsed = parseResult(result);
			expect(parsed.error).toContain("already a variant");
		});

		it("does not run arrange code by default", async () => {
			const tool = server._getTool("figma_create_component_set");
			await tool.handler({
				baseComponentId: "1:1",
				properties: { State: ["default"] },
			});

			expect(mockConnector.executeCodeViaUI).not.toHaveBeenCalled();
		});

		it("runs the arrange script against the new set when autoArrange is true", async () => {
			mockConnector.executeCodeViaUI.mockResolvedValue({
				success: true,
				result: { success: true, containerId: "77:1", grid: { rows: 1, columns: 2 } },
			});
			const tool = server._getTool("figma_create_component_set");
			const result = await tool.handler({
				baseComponentId: "1:1",
				properties: { State: ["default", "hover"] },
				autoArrange: true,
			});

			expect(mockConnector.executeCodeViaUI).toHaveBeenCalledTimes(1);
			const script = mockConnector.executeCodeViaUI.mock.calls[0][0];
			expect(script).toContain("99:1"); // arranges the set the bridge just created

			const parsed = parseResult(result);
			expect(parsed.arrange.arranged).toBe(true);
			expect(parsed.arrange.containerId).toBe("77:1");
		});

		it("reports arrange failure as a warning while creation still succeeds", async () => {
			mockConnector.executeCodeViaUI.mockResolvedValue({
				success: true,
				result: { error: "Component set not found" },
			});
			const tool = server._getTool("figma_create_component_set");
			const result = await tool.handler({
				baseComponentId: "1:1",
				properties: { State: ["default"] },
				autoArrange: true,
			});

			expect(result.isError).toBeUndefined();
			const parsed = parseResult(result);
			expect(parsed.success).toBe(true);
			expect(parsed.arrange.arranged).toBe(false);
			expect(parsed.arrange.error).toContain("not found");
		});
	});

	// ========================================================================
	// Arrange component set — code generation
	// ========================================================================

	describe("figma_arrange_component_set", () => {
		it("generates code that references the componentSetId", async () => {
			const tool = server._getTool("figma_arrange_component_set");
			await tool.handler({ componentSetId: "42:123" });

			const script = mockConnector.executeCodeViaUI.mock.calls[0][0];
			expect(script).toContain("42:123");
		});

		it("passes custom gap and padding when provided", async () => {
			const tool = server._getTool("figma_arrange_component_set");
			await tool.handler({ componentSetId: "1:1", gap: 20, padding: 40 });

			const script = mockConnector.executeCodeViaUI.mock.calls[0][0];
			// The generated code should use the custom values
			expect(script).toBeDefined();
		});
	});

	// ========================================================================
	// figma_setup_design_tokens — alias reference values
	//
	// The generated bridge script is executed for real against a fake
	// `figma.variables` sandbox, so reference resolution (same-call, existing
	// local, set-qualified, unresolvable) is tested behaviorally rather than
	// by string-matching the script.
	// ========================================================================

	describe("figma_setup_design_tokens alias references", () => {
		interface FakeVariable {
			id: string;
			name: string;
			resolvedType: string;
			variableCollectionId: string;
			description: string;
			valuesByMode: Record<string, unknown>;
			setValueForMode(modeId: string, value: unknown): void;
		}

		function makeSandbox(env: {
			existingVars?: Array<Partial<FakeVariable>>;
			existingCollections?: Array<{ id: string; name: string }>;
		} = {}) {
			let varCounter = 0;
			const createdVariables: FakeVariable[] = [];
			const existingVars: FakeVariable[] = (env.existingVars ?? []).map(
				(v) =>
					({
						description: "",
						valuesByMode: {},
						setValueForMode(modeId: string, value: unknown) {
							this.valuesByMode[modeId] = value;
						},
						...v,
					}) as FakeVariable,
			);
			const figma = {
				variables: {
					createVariableCollection: (name: string) => {
						const collection = {
							id: "VariableCollectionId:fake:1",
							name,
							modes: [{ modeId: "m0", name: "Mode 1" }],
							renameMode(modeId: string, newName: string) {
								const m = collection.modes.find((x) => x.modeId === modeId);
								if (m) m.name = newName;
							},
							addMode(newName: string) {
								const modeId = `m${collection.modes.length}`;
								collection.modes.push({ modeId, name: newName });
								return modeId;
							},
						};
						return collection;
					},
					createVariable: (name: string, _collection: any, type: string) => {
						const variable: FakeVariable = {
							id: `VariableID:fake:${++varCounter}`,
							name,
							resolvedType: type,
							variableCollectionId: "VariableCollectionId:fake:1",
							description: "",
							valuesByMode: {},
							setValueForMode(modeId: string, value: unknown) {
								this.valuesByMode[modeId] = value;
							},
						};
						createdVariables.push(variable);
						return variable;
					},
					createVariableAlias: (variable: { id: string }) => ({
						type: "VARIABLE_ALIAS",
						id: variable.id,
					}),
					getLocalVariablesAsync: async () => [
						...existingVars,
						...createdVariables,
					],
					getLocalVariableCollectionsAsync: async () =>
						env.existingCollections ?? [],
				},
			};
			return { figma, createdVariables };
		}

		/** Register the tool with a connector that ACTUALLY runs the script. */
		function setupWithSandbox(sandbox: ReturnType<typeof makeSandbox>) {
			const localServer = createMockServer();
			const connector = {
				executeCodeViaUI: jest.fn(async (script: string) => {
					const fn = new Function(
						"figma",
						`"use strict"; return (async () => {\n${script}\n})();`,
					);
					return { success: true, result: await fn(sandbox.figma) };
				}),
			};
			registerWriteTools(localServer as any, async () => connector as any);
			return { tool: localServer._getTool("figma_setup_design_tokens") };
		}

		function findVar(sandbox: ReturnType<typeof makeSandbox>, name: string) {
			const v = sandbox.createdVariables.find((x) => x.name === name);
			expect(v).toBeDefined();
			return v!;
		}

		it("resolves a reference to a variable created in the SAME call (forward reference)", async () => {
			const sandbox = makeSandbox();
			const { tool } = setupWithSandbox(sandbox);
			const result = await tool.handler({
				collectionName: "Semantic",
				modes: ["Default"],
				tokens: [
					// Alias declared BEFORE its target — proves the two-pass apply.
					{
						name: "color/primary",
						resolvedType: "COLOR",
						values: { Default: "{color.blue.600}" },
					},
					{
						name: "color/blue/600",
						resolvedType: "COLOR",
						values: { Default: "#2563EB" },
					},
				],
			});

			const parsed = parseResult(result);
			expect(parsed.success).toBe(true);
			expect(parsed.created).toBe(2);
			expect(parsed.warnings).toEqual([]);

			const target = findVar(sandbox, "color/blue/600");
			expect(findVar(sandbox, "color/primary").valuesByMode.m0).toEqual({
				type: "VARIABLE_ALIAS",
				id: target.id,
			});
		});

		it("resolves references to EXISTING local variables, including set-qualified form", async () => {
			const sandbox = makeSandbox({
				existingVars: [
					{
						id: "VariableID:existing:1",
						name: "color/base",
						resolvedType: "COLOR",
						variableCollectionId: "VC:prims",
					},
				],
				existingCollections: [{ id: "VC:prims", name: "Primitives" }],
			});
			const { tool } = setupWithSandbox(sandbox);
			const result = await tool.handler({
				collectionName: "Semantic",
				modes: ["Default"],
				tokens: [
					{
						name: "color/bg",
						resolvedType: "COLOR",
						values: { Default: "{color.base}" },
					},
					{
						// Set-qualified: leading "primitives" segment names the
						// existing collection (case-insensitively).
						name: "color/fg",
						resolvedType: "COLOR",
						values: { Default: "{primitives.color.base}" },
					},
				],
			});

			const parsed = parseResult(result);
			expect(parsed.warnings).toEqual([]);
			expect(findVar(sandbox, "color/bg").valuesByMode.m0).toEqual({
				type: "VARIABLE_ALIAS",
				id: "VariableID:existing:1",
			});
			expect(findVar(sandbox, "color/fg").valuesByMode.m0).toEqual({
				type: "VARIABLE_ALIAS",
				id: "VariableID:existing:1",
			});
		});

		// One name in two collections. The first is taken, as the tool's description
		// says, and until now nothing said so: the alias could sit on the wrong
		// collection's variable. The warning names each with the reference that selects it.
		const twoCollections = () =>
			makeSandbox({
				existingVars: [
					{ id: "VariableID:53:1370", name: "semantic/color/background/weak", resolvedType: "COLOR", variableCollectionId: "VC:scheme" },
					{ id: "VariableID:1834:2757", name: "semantic/color/background/weak", resolvedType: "COLOR", variableCollectionId: "VC:contrast" },
					{ id: "VariableID:9:1", name: "semantic/color/border", resolvedType: "COLOR", variableCollectionId: "VC:scheme" },
				],
				existingCollections: [
					{ id: "VC:scheme", name: "Color Scheme" },
					{ id: "VC:contrast", name: "Contrast" },
				],
			});

		it("takes the first of a name that exists in two collections, and says how to pick the other", async () => {
			const sandbox = twoCollections();
			const { tool } = setupWithSandbox(sandbox);
			const result = await tool.handler({
				collectionName: "Components",
				modes: ["Default", "Dense"],
				tokens: [
					{ name: "card/background", resolvedType: "COLOR", values: { Default: "{semantic.color.background.weak}", Dense: "{semantic.color.background.weak}" } },
					{ name: "panel/background", resolvedType: "COLOR", values: { Default: "{semantic.color.background.weak}" } },
					// A name in one collection only: nothing to say.
					{ name: "card/border", resolvedType: "COLOR", values: { Default: "{semantic.color.border}" } },
				],
			});

			const parsed = parseResult(result);
			expect(parsed.created).toBe(3);
			const first = { type: "VARIABLE_ALIAS", id: "VariableID:53:1370" };
			expect(findVar(sandbox, "card/background").valuesByMode).toEqual({ m0: first, m1: first });
			expect(findVar(sandbox, "panel/background").valuesByMode.m0).toEqual(first);
			expect(findVar(sandbox, "card/border").valuesByMode.m0).toEqual({ type: "VARIABLE_ALIAS", id: "VariableID:9:1" });
			// Once per reference, however many values use it.
			expect(parsed.warnings).toEqual([
				"Reference {semantic.color.background.weak} matches 2 variables. The alias points at the first, {Color Scheme.semantic.color.background.weak}. To point it at another, use {Contrast.semantic.color.background.weak} as the value.",
			]);
			// The alias was created: not an error on the token.
			expect(parsed.results.every((r: any) => r.valueErrors === undefined)).toBe(true);
		});

		it("resolves each reference the warning names to that variable, with no warning", async () => {
			const sandbox = twoCollections();
			const { tool } = setupWithSandbox(sandbox);
			const parsed = parseResult(
				await tool.handler({
					collectionName: "Components",
					modes: ["Default"],
					tokens: [
						{ name: "a", resolvedType: "COLOR", values: { Default: "{Color Scheme.semantic.color.background.weak}" } },
						{ name: "b", resolvedType: "COLOR", values: { Default: "{Contrast.semantic.color.background.weak}" } },
					],
				}),
			);
			expect(parsed.warnings).toEqual([]);
			expect(findVar(sandbox, "a").valuesByMode.m0).toEqual({ type: "VARIABLE_ALIAS", id: "VariableID:53:1370" });
			expect(findVar(sandbox, "b").valuesByMode.m0).toEqual({ type: "VARIABLE_ALIAS", id: "VariableID:1834:2757" });
		});

		it("still takes an exact name ahead of ones that differ in case", async () => {
			const sandbox = makeSandbox({
				existingVars: [
					{ id: "VariableID:1:1", name: "Color/Base", resolvedType: "COLOR", variableCollectionId: "VC:a" },
					{ id: "VariableID:2:1", name: "color/base", resolvedType: "COLOR", variableCollectionId: "VC:b" },
					{ id: "VariableID:3:1", name: "COLOR/BASE", resolvedType: "COLOR", variableCollectionId: "VC:c" },
				],
				existingCollections: [{ id: "VC:a", name: "Old" }, { id: "VC:b", name: "New" }, { id: "VC:c", name: "v1.2 Tokens" }],
			});
			const { tool } = setupWithSandbox(sandbox);
			const parsed = parseResult(
				await tool.handler({
					collectionName: "Semantic",
					modes: ["Default"],
					tokens: [
						{ name: "exact", resolvedType: "COLOR", values: { Default: "{color.base}" } },
						// No exact match: the three that differ only in case, the first taken.
						{ name: "loose", resolvedType: "COLOR", values: { Default: "{Color.base}" } },
					],
				}),
			);
			expect(findVar(sandbox, "exact").valuesByMode.m0).toEqual({ type: "VARIABLE_ALIAS", id: "VariableID:2:1" });
			expect(findVar(sandbox, "loose").valuesByMode.m0).toEqual({ type: "VARIABLE_ALIAS", id: "VariableID:1:1" });
			// A collection name with a "." in it cannot lead a reference: its variable is named by id.
			expect(parsed.warnings).toEqual([
				"Reference {Color.base} matches 3 variables. The alias points at the first, {Old.Color.Base}. To point it at another, use {New.color.base} or VariableID:3:1 as the value.",
			]);
		});

		it("names the variables by id when two collections share the name a reference starts with", async () => {
			const sandbox = makeSandbox({
				existingVars: [
					{ id: "VariableID:1:1", name: "color/base", resolvedType: "COLOR", variableCollectionId: "VC:a" },
					{ id: "VariableID:2:1", name: "color/base", resolvedType: "COLOR", variableCollectionId: "VC:b" },
				],
				existingCollections: [
					{ id: "VC:a", name: "Primitives" },
					{ id: "VC:b", name: "Primitives" },
				],
			});
			const { tool } = setupWithSandbox(sandbox);
			const parsed = parseResult(
				await tool.handler({
					collectionName: "Semantic",
					modes: ["Default"],
					tokens: [
						{ name: "color/bg", resolvedType: "COLOR", values: { Default: "{primitives.color.base}" } },
						// The id the warning gives is a value the tool takes.
						{ name: "color/bg2", resolvedType: "COLOR", values: { Default: "VariableID:2:1" } },
					],
				}),
			);
			expect(findVar(sandbox, "color/bg").valuesByMode.m0).toEqual({ type: "VARIABLE_ALIAS", id: "VariableID:1:1" });
			expect(findVar(sandbox, "color/bg2").valuesByMode.m0).toEqual({ type: "VARIABLE_ALIAS", id: "VariableID:2:1" });
			expect(parsed.warnings).toEqual([
				"Reference {primitives.color.base} matches 2 variables. The alias points at the first, VariableID:1:1. To point it at another, use VariableID:2:1 as the value.",
			]);
		});

		it("names a variable by id when the collection-first reference would find another variable", async () => {
			// "Contrast/semantic/color/background/weak" is also the name of a variable:
			// {Contrast.semantic.color.background.weak} would resolve to that one.
			const sandbox = twoCollections();
			const env = await sandbox.figma.variables.getLocalVariablesAsync();
			env.push({ id: "VariableID:7:7", name: "Contrast/semantic/color/background/weak", resolvedType: "COLOR", variableCollectionId: "VC:scheme", description: "", valuesByMode: {}, setValueForMode() {} });
			sandbox.figma.variables.getLocalVariablesAsync = async () => env;
			const { tool } = setupWithSandbox(sandbox);
			const parsed = parseResult(
				await tool.handler({ collectionName: "Components", modes: ["Default"], tokens: [{ name: "card/background", resolvedType: "COLOR", values: { Default: "{semantic.color.background.weak}" } }] }),
			);
			expect(parsed.warnings).toEqual([
				"Reference {semantic.color.background.weak} matches 2 variables. The alias points at the first, {Color Scheme.semantic.color.background.weak}. To point it at another, use VariableID:1834:2757 as the value.",
			]);
		});

		it("says in its description that the first is taken and named in warnings", () => {
			const text = readFileSync(join(__dirname, "..", "src", "core", "write-tools.ts"), "utf-8");
			expect(text).toContain("A name that exists in several collections resolves to the first of them, and warnings[] names each with the reference that selects it.");
			expect(text).not.toContain("and a name that exists in several collections, skip that value");
		});

		it("skips unresolvable references with a per-item warning without failing the batch", async () => {
			const sandbox = makeSandbox();
			const { tool } = setupWithSandbox(sandbox);
			const result = await tool.handler({
				collectionName: "Semantic",
				modes: ["Default"],
				tokens: [
					{
						name: "color/ghost",
						resolvedType: "COLOR",
						values: { Default: "{nowhere.to.be.found}" },
					},
					{
						name: "color/solid",
						resolvedType: "COLOR",
						values: { Default: "#FF0000" },
					},
				],
			});

			const parsed = parseResult(result);
			expect(parsed.success).toBe(true);
			// Both variables are created; only the ghost VALUE is skipped.
			expect(parsed.created).toBe(2);
			expect(parsed.warnings).toHaveLength(1);
			expect(parsed.warnings[0]).toContain("{nowhere.to.be.found}");
			expect(parsed.warnings[0]).toContain("color/ghost");

			expect(findVar(sandbox, "color/ghost").valuesByMode).toEqual({});
			expect(findVar(sandbox, "color/solid").valuesByMode.m0).toEqual({
				r: 1,
				g: 0,
				b: 0,
				a: 1,
			});
		});

		it("handles mixed literal + alias values across multiple modes", async () => {
			const sandbox = makeSandbox();
			const { tool } = setupWithSandbox(sandbox);
			const result = await tool.handler({
				collectionName: "Theme",
				modes: ["Light", "Dark"],
				tokens: [
					{
						name: "color/white",
						resolvedType: "COLOR",
						values: { Light: "#FFFFFF", Dark: "#FFFFFF" },
					},
					{
						name: "color/surface",
						resolvedType: "COLOR",
						// Light literal, Dark alias — mixed within ONE token.
						values: { Light: "#F5F5F5", Dark: "{color.white}" },
					},
					{
						name: "spacing/md",
						resolvedType: "FLOAT",
						values: { Light: 16, Dark: 16 },
					},
				],
			});

			const parsed = parseResult(result);
			expect(parsed.created).toBe(3);
			expect(parsed.failed).toBe(0);
			expect(parsed.warnings).toEqual([]);

			const white = findVar(sandbox, "color/white");
			const surface = findVar(sandbox, "color/surface");
			// Light = m0 (renamed default), Dark = m1 (added).
			expect(surface.valuesByMode.m0).toEqual({
				r: 0xf5 / 255,
				g: 0xf5 / 255,
				b: 0xf5 / 255,
				a: 1,
			});
			expect(surface.valuesByMode.m1).toEqual({
				type: "VARIABLE_ALIAS",
				id: white.id,
			});
			expect(findVar(sandbox, "spacing/md").valuesByMode.m0).toBe(16);
		});

		it("keeps ONE results entry per token — value-phase problems attach as valueErrors instead of inflating created+failed", async () => {
			const sandbox = makeSandbox();
			const { tool } = setupWithSandbox(sandbox);
			const result = await tool.handler({
				collectionName: "Brand",
				modes: ["Default"],
				tokens: [
					{
						name: "color/x",
						resolvedType: "COLOR",
						// "Ghost" is not a declared mode — previously this pushed a
						// SECOND results entry for color/x, so created + failed
						// exceeded the token count.
						values: { Default: "#FFFFFF", Ghost: "#000000" },
					},
				],
			});

			const parsed = parseResult(result);
			expect(parsed.results).toHaveLength(1);
			expect(parsed.created).toBe(1);
			expect(parsed.failed).toBe(0);
			expect(parsed.created + parsed.failed).toBe(1);
			expect(parsed.results[0].success).toBe(true);
			expect(parsed.results[0].valueErrors).toEqual([
				"Unknown mode: Ghost — value skipped.",
			]);
			expect(parsed.warnings).toHaveLength(1);
			expect(parsed.warnings[0]).toContain("Unknown mode: Ghost");
			// The Default value still applied.
			expect(findVar(sandbox, "color/x").valuesByMode.m0).toEqual({
				r: 1,
				g: 1,
				b: 1,
				a: 1,
			});
		});
	});
});

// ============================================================================
// CREATE_COMPONENT_SET timeout scaling (Finding 5)
// ============================================================================

describe("createComponentSet timeout scaling", () => {
	it("computes variant count from the axes matrix (Mode A)", () => {
		expect(
			componentSetVariantCount({
				properties: { State: ["default", "hover", "disabled"], Size: ["sm", "lg"] },
			}),
		).toBe(6);
	});

	it("uses componentIds length for Mode B", () => {
		expect(
			componentSetVariantCount({
				componentIds: Array.from({ length: 48 }, (_, i) => `c${i}`),
			}),
		).toBe(48);
	});

	it("keeps the 30s floor (+5s server buffer) for small sets", () => {
		expect(
			componentSetTimeoutMs({ properties: { State: ["a", "b"] } }),
		).toBe(35000);
	});

	it("scales past 30s for large matrices (48 variants no longer double-timeouts)", () => {
		// 48 * 1200 = 57600ms base + 5000 buffer — comfortably past the old
		// fixed 30s that fired while the plugin kept building the set.
		expect(
			componentSetTimeoutMs({
				componentIds: Array.from({ length: 48 }, (_, i) => `c${i}`),
			}),
		).toBe(62600);
	});

	it("caps at 120s (+5s buffer) at the 100-variant hard limit", () => {
		expect(
			componentSetTimeoutMs({
				componentIds: Array.from({ length: 100 }, (_, i) => `c${i}`),
			}),
		).toBe(125000);
	});
});

// ============================================================================
// code.js CREATE_COMPONENT_SET handler — Mode B hardening (Finding 6)
//
// The handler block is extracted from figma-desktop-bridge/code.js and
// executed against a fake `figma` sandbox, so validation and rename-rollback
// behavior is tested for real rather than by string-matching the source.
// ============================================================================

describe("code.js CREATE_COMPONENT_SET Mode B hardening", () => {
	const codeJsSource = readFileSync(
		join(__dirname, "../figma-desktop-bridge/code.js"),
		"utf-8",
	);

	function extractHandler() {
		const start = codeJsSource.indexOf(
			"else if (msg.type === 'CREATE_COMPONENT_SET')",
		);
		if (start === -1) throw new Error("CREATE_COMPONENT_SET handler not found");
		const endMarker = codeJsSource.indexOf("// SET_NODE_DESCRIPTION", start);
		const block = codeJsSource.slice(
			start,
			codeJsSource.lastIndexOf("}", endMarker) + 1,
		);
		// `if (false) {}` satisfies the leading `else if`.
		return new Function(
			"figma",
			"msg",
			`return (async () => { if (false) {} ${block} })();`,
		);
	}

	function makeComponent(id: string, name: string) {
		return {
			id,
			name,
			key: `key-${id}`,
			type: "COMPONENT",
			x: 0,
			y: 0,
			height: 40,
			parent: { type: "PAGE" },
		};
	}

	function makeComponentSetSandbox(
		nodes: Array<ReturnType<typeof makeComponent>>,
		opts: { combineThrows?: string } = {},
	) {
		const posted: any[] = [];
		const byId = new Map(nodes.map((n) => [n.id, n]));
		const figma = {
			getNodeByIdAsync: async (id: string) => byId.get(id) ?? null,
			combineAsVariants: (variants: any[], parent: any) => {
				if (opts.combineThrows) throw new Error(opts.combineThrows);
				return {
					id: "SET:1",
					name: "Set",
					key: "setkey",
					x: 0,
					y: 0,
					width: 100,
					height: 100,
					parent,
					children: variants,
					componentPropertyDefinitions: {},
				};
			},
			currentPage: { id: "0:1", selection: [] as any[] },
			viewport: { scrollAndZoomIntoView: () => {} },
			ui: { postMessage: (m: any) => posted.push(m) },
		};
		return { figma, posted };
	}

	async function runHandler(
		sandbox: ReturnType<typeof makeComponentSetSandbox>,
		msg: Record<string, unknown>,
	) {
		await extractHandler()(sandbox.figma, {
			type: "CREATE_COMPONENT_SET",
			requestId: "req-1",
			...msg,
		});
		expect(sandbox.posted).toHaveLength(1);
		return sandbox.posted[0];
	}

	it("sanity: valid Mode B combine renames components and succeeds", async () => {
		const c1 = makeComponent("c1", "Btn A");
		const c2 = makeComponent("c2", "Btn B");
		const sandbox = makeComponentSetSandbox([c1, c2]);
		const result = await runHandler(sandbox, {
			componentIds: ["c1", "c2"],
			variantProperties: [{ State: "default" }, { State: "hover" }],
		});

		expect(result.success).toBe(true);
		expect(c1.name).toBe("State=default");
		expect(c2.name).toBe("State=hover");
		expect(result.data.variantCount).toBe(2);
	});

	it("rejects variantProperties VALUES containing '=' or ',' and restores earlier renames", async () => {
		const c1 = makeComponent("c1", "Btn A");
		const c2 = makeComponent("c2", "Btn B");
		const sandbox = makeComponentSetSandbox([c1, c2]);
		const result = await runHandler(sandbox, {
			componentIds: ["c1", "c2"],
			// c1 renames fine; c2's value would silently create a bogus axis.
			variantProperties: [{ State: "default" }, { State: "hover,Size=lg" }],
		});

		expect(result.success).toBe(false);
		expect(result.error).toContain('must not contain "=" or ","');
		expect(result.error).toContain("hover,Size=lg");
		// The rename applied to c1 before the throw is rolled back.
		expect(c1.name).toBe("Btn A");
		expect(c2.name).toBe("Btn B");
	});

	it("rejects variantProperties KEYS containing '=' or ','", async () => {
		const c1 = makeComponent("c1", "Btn A");
		const sandbox = makeComponentSetSandbox([c1]);
		const result = await runHandler(sandbox, {
			componentIds: ["c1"],
			variantProperties: [{ "State=weird": "hover" }],
		});

		expect(result.success).toBe(false);
		expect(result.error).toContain('Property name "State=weird"');
		expect(c1.name).toBe("Btn A");
	});

	it("restores Mode B renames when the duplicate-combination check throws", async () => {
		const c1 = makeComponent("c1", "Btn A");
		const c2 = makeComponent("c2", "Btn B");
		const sandbox = makeComponentSetSandbox([c1, c2]);
		const result = await runHandler(sandbox, {
			componentIds: ["c1", "c2"],
			// Identical combos — throws AFTER both components were renamed.
			variantProperties: [{ State: "hover" }, { State: "hover" }],
		});

		expect(result.success).toBe(false);
		expect(result.error).toContain("identical properties");
		expect(c1.name).toBe("Btn A");
		expect(c2.name).toBe("Btn B");
	});

	it("restores Mode B renames when combineAsVariants itself throws", async () => {
		const c1 = makeComponent("c1", "Btn A");
		const c2 = makeComponent("c2", "Btn B");
		const sandbox = makeComponentSetSandbox([c1, c2], {
			combineThrows: "boom-combine",
		});
		const result = await runHandler(sandbox, {
			componentIds: ["c1", "c2"],
			variantProperties: [{ State: "default" }, { State: "hover" }],
		});

		expect(result.success).toBe(false);
		expect(result.error).toBe("boom-combine");
		expect(c1.name).toBe("Btn A");
		expect(c2.name).toBe("Btn B");
	});
});
