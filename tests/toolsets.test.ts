import { APP_TOOLS, CORE_TOOLS, TOOLSETS, parseToolsetsEnv, toolsetOf } from "../src/core/toolsets";
import { TOOL_KINDS } from "../src/core/tool-annotations";

describe("toolsets", () => {
	it("puts every annotated tool in exactly one toolset", () => {
		const seen = new Map<string, string>();
		for (const t of CORE_TOOLS) seen.set(t, "core");
		for (const [set, def] of Object.entries(TOOLSETS)) {
			for (const t of def.tools) {
				expect(seen.has(t) ? `${t} in ${seen.get(t)} and ${set}` : "").toBe("");
				seen.set(t, set);
			}
		}
		const missing = Object.keys(TOOL_KINDS).filter((t) => !toolsetOf(t));
		expect(missing).toEqual([]);
	});
	it("lists only real tools", () => {
		const all = [...CORE_TOOLS, ...APP_TOOLS, ...Object.values(TOOLSETS).flatMap((s) => s.tools)];
		expect(all.filter((t) => !TOOL_KINDS[t])).toEqual([]);
	});
	it("parses FIGMA_TOOLSETS", () => {
		expect(parseToolsetsEnv(undefined)).toEqual(new Set(["core"]));
		expect(parseToolsetsEnv("all")).toBe("all");
		expect(parseToolsetsEnv("variables, parity,bogus")).toEqual(new Set(["core", "variables", "parity"]));
		expect(parseToolsetsEnv("assets")).toEqual(new Set(["core", "assets"]));
		expect(parseToolsetsEnv("figjam")).toEqual(new Set(["core", "figjam"]));
	});
	it("puts the diagram tools in the figjam toolset, and its description names diagrams", () => {
		const diagrams = ["figjam_generate_diagram", "figjam_replace_diagram", "figjam_read_diagram"];
		expect(TOOLSETS.figjam.tools).toEqual(expect.arrayContaining(diagrams));
		for (const t of diagrams) {
			expect(toolsetOf(t)).toBe("figjam");
			expect(CORE_TOOLS).not.toContain(t);
		}
		// figma_enable_toolsets lists this description, so it carries the words a model looks for.
		for (const word of [/diagrams/, /Mermaid/, /JSON/, /flowchart/, /sequence/, /state/, /ER/, /gantt/, /architecture/]) {
			expect(TOOLSETS.figjam.description).toMatch(word);
		}
		expect(parseToolsetsEnv("codeconnect,assets")).toEqual(new Set(["core", "codeconnect", "assets"]));
	});
	it("groups the six Code Connect tools in the codeconnect toolset, right after parity", () => {
		expect(TOOLSETS.codeconnect.tools).toEqual([
			"figma_generate_code_connect",
			"figma_get_code_connect_map",
			"figma_audit_code_connect",
			"figma_preview_code_connect",
			"figma_publish_code_connect",
			"figma_unpublish_code_connect",
		]);
		for (const t of TOOLSETS.codeconnect.tools) expect(toolsetOf(t)).toBe("codeconnect");
		for (const t of TOOLSETS.codeconnect.tools) expect(CORE_TOOLS).not.toContain(t);
		// Key order is the catalog order in figma_enable_toolsets' description.
		const names = Object.keys(TOOLSETS);
		expect(names.indexOf("codeconnect")).toBe(names.indexOf("parity") + 1);
		expect(TOOLSETS.codeconnect.description).toMatch(/^Code Connect: /);
		expect(TOOLSETS.codeconnect.description).toMatch(/publish/);
	});
	it("groups SVG/image import, web page import and asset export in the assets toolset", () => {
		expect(TOOLSETS.assets.tools).toEqual(["figma_import_svg", "figma_import_image", "figma_import_html", "figma_export_assets"]);
		for (const t of TOOLSETS.assets.tools) expect(toolsetOf(t)).toBe("assets");
		// The import tools stay out of core: they are reached through figma_enable_toolsets.
		for (const t of TOOLSETS.assets.tools) expect(CORE_TOOLS).not.toContain(t);
		// The toolset description carries the words a model looks for.
		expect(TOOLSETS.assets.description).toMatch(/icons/);
		expect(TOOLSETS.assets.description).toMatch(/SVG/);
		expect(TOOLSETS.assets.description).toMatch(/export/);
		expect(TOOLSETS.assets.description).toMatch(/web pages/);
		expect(TOOLSETS.assets.description).toMatch(/HTML/);
	});
});

import { applyToolsets, registerToolsetTools, resetEnabledToolsets } from "../src/core/toolsets";

describe("toolsets across per-request servers (sessionless HTTP)", () => {
	const fakeServer = () => {
		const reg: Record<string, any> = {};
		const mk = (name: string, handler?: any) => (reg[name] = { enabled: true, enable() { this.enabled = true; }, disable() { this.enabled = false; }, handler });
		for (const n of ["figma_get_status", "figma_export_tokens", "figma_list_slides"]) mk(n);
		const server: any = { _registeredTools: reg, registerTool: (n: string, _c: any, h: any) => mk(n, h), sendToolListChanged: () => {} };
		registerToolsetTools(server);
		return server;
	};
	beforeEach(() => resetEnabledToolsets());

	it("a toolset enabled on one server is on in the next server built", async () => {
		const first = fakeServer();
		applyToolsets(first, new Set(["core"]));
		expect(first._registeredTools.figma_export_tokens.enabled).toBe(false);
		await first._registeredTools.figma_enable_toolsets.handler({ toolsets: ["variables"] });
		const second = fakeServer();
		applyToolsets(second, new Set(["core"]));
		expect(second._registeredTools.figma_export_tokens.enabled).toBe(true);
		expect(second._registeredTools.figma_list_slides.enabled).toBe(false);
	});
});

describe("figma_call is not a permission bypass", () => {
	const setup = () => {
		const reg: Record<string, any> = {};
		const mk = (name: string, o: any = {}) => (reg[name] = { enabled: true, handler: async (a: any) => ({ content: [{ type: "text", text: JSON.stringify({ ran: name, a }) }] }), ...o });
		mk("figma_delete_node");
		mk("figma_export_tokens", { annotations: { destructiveHint: false } });
		mk("figma_delete_variable", { annotations: { destructiveHint: true } });
		const server: any = { _registeredTools: reg, registerTool: (n: string, _c: any, h: any) => mk(n, { handler: h }) };
		registerToolsetTools(server);
		return (tool: string, args?: string) => reg.figma_call.handler({ tool, arguments: args }, {}).then((r: any) => JSON.parse(r.content[0].text));
	};
	it("refuses core and destructive tools", async () => {
		const call = setup();
		expect((await call("figma_delete_node")).error).toMatch(/core tool/);
		expect((await call("figma_delete_variable")).error).toMatch(/delete or overwrite/);
	});
	it("runs an enabled, non-destructive toolset tool with JSON arguments", async () => {
		const call = setup();
		expect(await call("figma_export_tokens", '{"format":"css"}')).toEqual({ ran: "figma_export_tokens", a: { format: "css" } });
		expect((await call("figma_export_tokens", "[1]")).error).toMatch(/JSON object/);
	});
});

describe("figma_enable_toolsets names the tools figma_call refuses", () => {
	const setup = (hints: Record<string, boolean>) => {
		const reg: Record<string, any> = {};
		const mk = (name: string, o: any = {}) => (reg[name] = { enabled: false, ...o });
		for (const [name, destructiveHint] of Object.entries(hints)) mk(name, { annotations: { destructiveHint } });
		const server: any = { _registeredTools: reg, registerTool: (n: string, _c: any, h: any) => mk(n, { enabled: true, handler: h }), sendToolListChanged: () => {} };
		registerToolsetTools(server);
		return async (toolsets: string[]) => JSON.parse((await reg.figma_enable_toolsets.handler({ toolsets })).content[0].text);
	};
	beforeEach(() => resetEnabledToolsets());

	it("lists the destructive-hinted assets tools and how to reach them", async () => {
		const enable = setup({ figma_import_svg: true, figma_import_image: false, figma_export_assets: true });
		const res = await enable(["assets"]);
		expect(res.tools).toEqual(["figma_import_svg", "figma_import_image", "figma_export_assets"]);
		expect(res.note).toContain("figma_import_svg and figma_export_assets can delete or overwrite, so they can't run through figma_call.");
		expect(res.note).toContain("Call them by name");
		expect(res.note).toContain("include assets in FIGMA_TOOLSETS");
		expect(res.note).not.toContain("figma_import_image can");
	});

	it("names figjam_replace_diagram, and only it, when figjam is enabled", async () => {
		const enable = setup({ figjam_create_sticky: false, figjam_generate_diagram: false, figjam_replace_diagram: true, figjam_read_diagram: false });
		const res = await enable(["figjam"]);
		expect(res.tools).toEqual(["figjam_create_sticky", "figjam_generate_diagram", "figjam_replace_diagram", "figjam_read_diagram"]);
		expect(res.note).toContain("figjam_replace_diagram can delete or overwrite, so it can't run through figma_call. Call it by name;");
		expect(res.note).toContain("include figjam in FIGMA_TOOLSETS");
		expect(res.note).not.toContain("figjam_generate_diagram can");
	});

	it("lists the Code Connect tools that must be called by name, and not map or audit", async () => {
		const enable = setup({
			figma_generate_code_connect: true,
			figma_get_code_connect_map: false,
			figma_audit_code_connect: false,
			figma_preview_code_connect: true,
			figma_publish_code_connect: true,
			figma_unpublish_code_connect: true,
		});
		const res = await enable(["codeconnect"]);
		expect(res.tools).toEqual(TOOLSETS.codeconnect.tools);
		expect(res.note).toContain(
			"figma_generate_code_connect, figma_preview_code_connect, figma_publish_code_connect and figma_unpublish_code_connect can delete or overwrite, so they can't run through figma_call.",
		);
		expect(res.note).toContain("include codeconnect in FIGMA_TOOLSETS");
		expect(res.note).not.toMatch(/figma_get_code_connect_map|figma_audit_code_connect/);
	});

	it("says nothing extra when every enabled tool can run through figma_call", async () => {
		const enable = setup({ figma_get_styles: false });
		const res = await enable(["inspect"]);
		expect(res.note).toBe("These tools are now listed. If your client doesn't show them yet, call them through figma_call({ tool, arguments }).");
	});

	it("uses the singular for one tool", async () => {
		const enable = setup({ figma_export_tokens: true, figma_create_variable: false });
		const res = await enable(["variables"]);
		expect(res.note).toContain("figma_export_tokens can delete or overwrite, so it can't run through figma_call. Call it by name; if your client doesn't list it,");
	});
});

describe("MCP Apps launchers", () => {
	const saved = process.env.ENABLE_MCP_APPS;
	afterEach(() => {
		if (saved === undefined) delete process.env.ENABLE_MCP_APPS;
		else process.env.ENABLE_MCP_APPS = saved;
		resetEnabledToolsets();
	});
	const serverWith = (names: string[]) => {
		const reg: Record<string, any> = {};
		for (const n of names) reg[n] = { enabled: true, enable() { this.enabled = true; }, disable() { this.enabled = false; } };
		return { _registeredTools: reg } as any;
	};

	it("stay on with the default toolsets when ENABLE_MCP_APPS=true, so hosts can render the apps", () => {
		process.env.ENABLE_MCP_APPS = "true";
		const server = serverWith(["figma_browse_tokens", "figma_audit_design_system", "token_browser_refresh", "ds_dashboard_refresh", "figma_audit_design_system_report"]);
		applyToolsets(server, new Set(["core"]));
		expect(server._registeredTools.figma_browse_tokens.enabled).toBe(true);
		expect(server._registeredTools.figma_audit_design_system.enabled).toBe(true);
		expect(server._registeredTools.token_browser_refresh.enabled).toBe(true);
		expect(server._registeredTools.ds_dashboard_refresh.enabled).toBe(true);
		// The plain-data report is not an app launcher; it stays in parity.
		expect(server._registeredTools.figma_audit_design_system_report.enabled).toBe(false);
	});
	it("keep their toolsets when apps are off", () => {
		delete process.env.ENABLE_MCP_APPS;
		expect(toolsetOf("figma_browse_tokens")).toBe("inspect");
		expect(toolsetOf("figma_audit_design_system")).toBe("parity");
	});
});
