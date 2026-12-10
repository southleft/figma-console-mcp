// figma_get_file_data's enrich statistics were a constant 0; they now come from
// the fetched COMPONENT nodes via enrichComponent's own token walk.

import { EnrichmentService } from "../src/core/enrichment/enrichment-service.js";
import { registerFigmaAPITools } from "../src/core/figma-tools";

const stubLogger = {
	info: () => {},
	warn: () => {},
	error: () => {},
	debug: () => {},
} as any;

const red = { r: 1, g: 0, b: 0, a: 1 };
const black = { r: 0, g: 0, b: 0, a: 1 };
const alias = (id: string) => ({ type: "VARIABLE_ALIAS", id });

// One hardcoded fill on the root, one variable-bound fill on the child: 50%.
const button = {
	id: "1:1",
	type: "COMPONENT",
	name: "Button",
	fills: [{ type: "SOLID", color: red }],
	children: [
		{
			id: "1:2",
			type: "TEXT",
			name: "Label",
			fills: [{ type: "SOLID", color: black }],
			boundVariables: { fills: [alias("VariableID:1:1")] },
		},
	],
};

// Fully tokenized: bound fill, bound padding, and a fill style. 100%.
const cardTokenized = {
	id: "2:1",
	type: "COMPONENT",
	name: "State=Default",
	fills: [{ type: "SOLID", color: black }],
	boundVariables: {
		fills: [alias("VariableID:1:1")],
		paddingLeft: alias("VariableID:1:2"),
	},
	paddingLeft: 16,
	styles: { effect: "S:shadow" },
};

// Three hardcoded values (fill, stroke, cornerRadius), one bound: 25%.
const cardHover = {
	id: "2:2",
	type: "COMPONENT",
	name: "State=Hover",
	fills: [{ type: "SOLID", color: red }],
	strokes: [{ type: "SOLID", color: black }],
	cornerRadius: 8,
	boundVariables: { paddingLeft: alias("VariableID:1:2") },
	paddingLeft: 16,
};

function fileWith(pageChildren: any[]) {
	return {
		fileKey: "abc123",
		name: "Design System",
		lastModified: "2026-01-01T00:00:00Z",
		version: "1",
		document: {
			id: "0:0",
			type: "DOCUMENT",
			name: "Document",
			children: [
				{ id: "0:1", type: "CANVAS", name: "Page 1", children: pageChildren },
			],
		},
		components: {},
		styles: { "S:shadow": { name: "Elevation/1", styleType: "EFFECT" } },
	};
}

async function statisticsFor(fileData: any) {
	const service = new EnrichmentService(stubLogger);
	const enriched = await service.enrichFileData(fileData, {
		enrich: true,
		include_usage: true,
	});
	return enriched.statistics!;
}

describe("enrichFileData statistics", () => {
	it("scores a component's hardcoded and token-bound values instead of reporting 0", async () => {
		const stats = await statisticsFor(fileWith([button]));

		expect(stats.components_analyzed).toBe(1);
		expect(stats.average_token_coverage).toBe(50);
		expect(stats.total_hardcoded_values).toBe(1);
	});

	it("matches enrichComponent's token_coverage for the same component", async () => {
		const fileData = fileWith([button]);
		const service = new EnrichmentService(stubLogger);
		const component = await service.enrichComponent(
			button,
			"abc123",
			{ enrich: true },
			fileData,
		);
		const stats = await statisticsFor(fileData);

		expect(component.token_coverage).toBe(50);
		expect(stats.average_token_coverage).toBe(component.token_coverage);
		expect(stats.total_hardcoded_values).toBe(
			component.hardcoded_values!.length,
		);
	});

	it("averages per component and sums hardcoded values across nested frames and variant sets", async () => {
		const stats = await statisticsFor(
			fileWith([
				button,
				{
					id: "3:0",
					type: "SECTION",
					name: "Cards",
					children: [
						{
							id: "2:0",
							type: "COMPONENT_SET",
							name: "Card",
							children: [cardTokenized, cardHover],
						},
					],
				},
			]),
		);

		// (50 + 100 + 25) / 3 = 58.33
		expect(stats.components_analyzed).toBe(3);
		expect(stats.average_token_coverage).toBe(58);
		expect(stats.total_hardcoded_values).toBe(4);
	});

	it("counts a component's style references as tokenized", async () => {
		const badge = {
			id: "4:1",
			type: "COMPONENT",
			name: "Badge",
			fills: [{ type: "SOLID", color: red }],
		};

		expect(
			(await statisticsFor(fileWith([badge]))).average_token_coverage,
		).toBe(0);
		const styled = { ...badge, styles: { effect: "S:shadow" } };
		expect(
			(await statisticsFor(fileWith([styled]))).average_token_coverage,
		).toBe(50);
	});

	it("ignores hardcoded values outside components", async () => {
		const stats = await statisticsFor(
			fileWith([
				{
					id: "5:1",
					type: "FRAME",
					name: "Scratch",
					fills: [{ type: "SOLID", color: red }],
					children: [button],
				},
			]),
		);

		expect(stats.components_analyzed).toBe(1);
		expect(stats.total_hardcoded_values).toBe(1);
	});

	it("reports null coverage, not 0, when the fetched depth holds no component nodes", async () => {
		const stats = await statisticsFor(fileWith([]));

		expect(stats.components_analyzed).toBe(0);
		expect(stats.average_token_coverage).toBeNull();
		expect(stats.total_hardcoded_values).toBe(0);
	});

	it("tolerates a missing document", async () => {
		const { document: _omit, ...noDocument } = fileWith([button]);
		const stats = await statisticsFor(noDocument);

		expect(stats.components_analyzed).toBe(0);
		expect(stats.average_token_coverage).toBeNull();
	});

	it("keeps the existing statistics fields", async () => {
		const fileData = {
			...fileWith([button]),
			components: { "1:1": { name: "Button" } },
		};
		const stats = await statisticsFor(fileData);

		expect(stats.total_components).toBe(1);
		expect(stats.total_styles).toBe(1);
		expect(stats.audit_issues_count).toBe(0);
	});
});

describe("enrichComponent output is unchanged by the shared walk", () => {
	it("reports styles, variables, hardcoded values and coverage for a component", async () => {
		const service = new EnrichmentService(stubLogger);
		const fileData = fileWith([cardHover]);
		const enriched = await service.enrichComponent(
			{ ...cardHover, styles: { effect: "S:shadow", text: "S:missing" } },
			"abc123",
			{ enrich: true },
			fileData,
		);

		expect(enriched.styles_used).toEqual([
			expect.objectContaining({
				style_id: "S:shadow",
				style_name: "Elevation/1",
				property: "effect",
			}),
		]);
		expect(enriched.variables_used).toEqual([
			{
				variableId: "VariableID:1:2",
				variableName: "VariableID:1:2",
				property: "paddingLeft",
				nodePath: "State=Hover",
			},
		]);
		expect(enriched.hardcoded_values).toEqual([
			{ property: "fill", value: "rgb(255, 0, 0)", nodePath: "State=Hover" },
			{ property: "stroke", value: "rgb(0, 0, 0)", nodePath: "State=Hover" },
			{ property: "cornerRadius", value: 8, nodePath: "State=Hover" },
		]);
		// 1 variable + 1 style of 5 properties
		expect(enriched.token_coverage).toBe(40);
	});

	it("leaves styles_used unset when the component has no style references", async () => {
		const service = new EnrichmentService(stubLogger);
		const enriched = await service.enrichComponent(
			button,
			"abc123",
			{ enrich: true },
			fileWith([button]),
		);

		expect(enriched.styles_used).toBeUndefined();
		expect(enriched.token_coverage).toBe(50);
	});
});

describe("figma_get_file_data with enrich", () => {
	function registerWith(fileData: any) {
		const tools: Record<string, any> = {};
		const server = {
			registerTool: (name: string, _cfg: any, handler: any) => {
				tools[name] = handler;
			},
		};
		const api = { getFile: jest.fn().mockResolvedValue(fileData) };
		registerFigmaAPITools(
			server as any,
			async () => api as any,
			() => "https://www.figma.com/design/abc123/Design-System",
			new Map(),
		);
		return tools.figma_get_file_data;
	}

	it("returns computed token statistics to the caller", async () => {
		const handler = registerWith(fileWith([button]));
		const result = await handler({
			depth: 3,
			verbosity: "summary",
			enrich: true,
		});
		const body = JSON.parse(result.content[0].text);

		expect(body.enriched).toBe(true);
		expect(body.statistics).toMatchObject({
			components_analyzed: 1,
			average_token_coverage: 50,
			total_hardcoded_values: 1,
		});
	});

	it("counts a color style on a child layer as tokenised, not hardcoded", async () => {
		const service = new EnrichmentService(stubLogger);
		const red = { type: "SOLID", color: { r: 1, g: 0, b: 0 } };
		const fileData = {
			styles: { "S:1": { name: "Brand/Red", style_type: "FILL" } },
			components: { "1:1": { name: "Card" } },
			document: {
				id: "0:0", type: "DOCUMENT", children: [{
					id: "0:1", type: "CANVAS", children: [{
						id: "1:1", type: "COMPONENT", name: "Card", fills: [],
						children: [
							{ id: "1:2", type: "RECTANGLE", name: "Styled", fills: [red], styles: { fill: "S:1" } },
							{ id: "1:3", type: "RECTANGLE", name: "Raw", fills: [red] },
						],
					}],
				}],
			},
		};
		const out: any = await service.enrichFileData(fileData, { enrich: true } as any);
		expect(out.statistics.total_hardcoded_values).toBe(1);
		expect(out.statistics.average_token_coverage).toBe(50);
	});
});
