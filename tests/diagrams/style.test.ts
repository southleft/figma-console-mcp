import { WarningSink } from "../../src/core/diagrams/errors";
import { parseMermaid } from "../../src/core/diagrams/mermaid/index";
import type { DNode, GraphModel, Rgba } from "../../src/core/diagrams/model";
import {
	checkTextContrast,
	contrastRatio,
	CSS_COLORS,
	DARK_TEXT,
	finalizeColor,
	LIGHT_TEXT,
	mergeStyles,
	parseColor,
	parseHex,
	parseMermaidCss,
	pickTextColor,
	resolveColorName,
	resolveStyle,
	SECTION_TINTS,
	SHAPE_PALETTE,
	snapColor,
	splitCssDeclarations,
	themeConnectorColor,
	themePaint,
	themeRoleForNode,
	themeSectionTint,
	thickWeight,
	toHex,
} from "../../src/core/diagrams/style";

const hex = (c: Rgba | null | undefined) => (c ? toHex(c) : null);

describe("parseColor", () => {
	it.each<[string, string, number]>([
		["#f00", "#FF0000", 1],
		["#f008", "#FF0000", 0x88 / 255],
		["#ff0000", "#FF0000", 1],
		["#ff000080", "#FF0000", 0x80 / 255],
		["rgb(255, 0, 0)", "#FF0000", 1],
		["rgb(100%, 0%, 0%)", "#FF0000", 1],
		["rgba(255,0,0,0.5)", "#FF0000", 0.5],
		["rgb(255 0 0 / 50%)", "#FF0000", 0.5],
		["hsl(0, 100%, 50%)", "#FF0000", 1],
		["hsl(120deg 100% 25%)", "#008000", 1],
		["hsla(240, 100%, 50%, 0.25)", "#0000FF", 0.25],
		["red", "#FF0000", 1],
		["RebeccaPurple", "#663399", 1],
		["light-gray", "#D3D3D3", 1],
	])("%s", (input, expected, alpha) => {
		const c = parseColor(input);
		expect(hex(c)).toBe(expected);
		expect(c?.a).toBeCloseTo(alpha, 5);
	});

	it("transparent has alpha 0", () => {
		expect(parseColor("transparent")?.a).toBe(0);
	});

	it.each(["#12", "#12345", "#ggg", "rgb(1,2)", "hsl(0,1,2)", "notacolor", "", "url(x)", "rgb(a,b,c)"])("rejects %p", (input) => {
		expect(parseColor(input)).toBeNull();
	});

	it("has the 148 CSS named colors", () => {
		expect(CSS_COLORS.size).toBe(148);
	});
});

describe("name resolution order", () => {
	it("JSON: FigJam palette first, then CSS", () => {
		expect(hex(resolveColorName("lightBlue", "shape", "json"))).toBe("#C2E5FF");
		expect(hex(resolveColorName("tomato", "shape", "json"))).toBe("#FF6347");
		expect(hex(resolveColorName("blue", "connector", "json"))).toBe("#3DADFF");
		expect(hex(resolveColorName("blue", "section", "json"))).toBe("#F5FBFF");
		expect(hex(resolveColorName("lightBlue", "section", "json"))).toBe("#F5FBFF");
		expect(hex(resolveColorName("violet", "sticky", "json"))).toBe(hex({ r: 0.78, g: 0.65, b: 1, a: 1 }));
	});

	it("Mermaid CSS: CSS names only", () => {
		expect(hex(resolveColorName("lightBlue", "shape", "mermaid"))).toBe("#ADD8E6");
		expect(hex(resolveColorName("blue", "shape", "mermaid"))).toBe("#0000FF");
		expect(resolveColorName("lightViolet", "shape", "mermaid")).toBeNull();
	});
});

describe("palette snapping (CIEDE2000)", () => {
	it.each([
		["#f9f", "lightPink"],
		["#333", "black"],
		["#ff0000", "red"],
		["#ccffcc", "lightGreen"],
		["#FFF5AD", "lightYellow"],
		["#D3D3D3", "lightGray"],
	])("fill %s → %s", (input, name) => {
		expect(snapColor(parseHex(input)!, "fill").name).toBe(name);
	});

	it("shape fills bring their coordinated stroke", () => {
		const s = snapColor(parseHex("#ccffcc")!, "fill");
		expect(s.hex).toBe("#CDF4D3");
		expect(s.strokeHex).toBe("#66D575");
	});

	it("section and connector palettes", () => {
		expect(snapColor(parseHex("#FFFFDE")!, "section").hex).toBe("#FFFBF0");
		expect(snapColor(parseHex("#e8f4ff")!, "section").hex).toBe("#F5FBFF");
		expect(snapColor(parseHex("#333333")!, "connector").name).toBe("black");
		expect(snapColor(parseHex("#ff0000")!, "connector").name).toBe("red");
		expect(SECTION_TINTS).toHaveLength(10);
	});

	it("finalizeColor snaps in palette mode with COLOR_SNAPPED and keeps alpha as opacity in exact mode", () => {
		const w = new WarningSink();
		const p = finalizeColor(parseHex("#f9f")!, "fill", "palette", w, "#f9f");
		expect(p).toEqual({ hex: "#FFC2EC", name: "lightPink", strokeHex: "#F849C1" });
		expect(w.get("COLOR_SNAPPED")?.examples).toEqual(["#f9f → lightPink"]);
		const e = finalizeColor(parseHex("#ff000080")!, "fill", "exact");
		expect(e).toEqual({ hex: "#FF0000", opacity: 0.502 });
		expect(finalizeColor(parseHex("#00ff00")!, "fill", "exact")).toEqual({ hex: "#00FF00" });
	});

	it("a palette color itself doesn't warn; alpha 0 means no paint", () => {
		const w = new WarningSink();
		expect(finalizeColor(parseHex("#C2E5FF")!, "fill", "palette", w)?.name).toBe("lightBlue");
		expect(w.has("COLOR_SNAPPED")).toBe(false);
		expect(finalizeColor({ r: 1, g: 0, b: 0, a: 0 }, "fill", "palette")).toBeNull();
	});

	it("stickies always snap to sticky colors", () => {
		expect(finalizeColor(parseHex("#874FFF")!, "sticky", "exact")?.name).toBe("PURPLE");
	});
});

describe("contrast (§11.4)", () => {
	const preset = (name: string) => parseHex(SHAPE_PALETTE.find((p) => p.name === name)!.fill)!;

	it.each([
		["blue", "dark", 6.84],
		["green", "dark", undefined],
		["orange", "dark", undefined],
		["yellow", "dark", undefined],
		["black", "light", undefined],
		["darkGray", "light", 4.61],
		["violet", "light", 4.57],
	])("%s → %s text", (name, which, ratio) => {
		const fill = preset(name);
		const text = pickTextColor(fill);
		expect(hex(text)).toBe(which === "dark" ? "#1E1E1E" : "#FFFFFF");
		if (ratio !== undefined) expect(contrastRatio(fill, text)).toBeCloseTo(ratio, 2);
	});

	it("gives at least 4.5:1 for every preset where either color can", () => {
		for (const p of SHAPE_PALETTE) {
			const fill = parseHex(p.fill)!;
			const best = Math.max(contrastRatio(fill, DARK_TEXT), contrastRatio(fill, LIGHT_TEXT));
			const chosen = contrastRatio(fill, pickTextColor(fill));
			expect(chosen).toBeCloseTo(best, 6);
			if (best >= 4.5) expect(chosen).toBeGreaterThanOrEqual(4.5);
		}
	});

	it("no fill → dark text", () => {
		expect(hex(pickTextColor(null))).toBe("#1E1E1E");
		expect(hex(pickTextColor({ r: 0, g: 0, b: 0, a: 0 }))).toBe("#1E1E1E");
	});

	it("an explicit low-contrast color warns but is kept", () => {
		const w = new WarningSink();
		const ratio = checkTextContrast(parseHex("#FFFFFF")!, preset("lightBlue"), w, "n1");
		expect(ratio).toBeLessThan(3);
		expect(w.get("LOW_CONTRAST")?.examples[0]).toContain("n1");
		const ok = new WarningSink();
		checkTextContrast(DARK_TEXT, preset("lightBlue"), ok);
		expect(ok.has("LOW_CONTRAST")).toBe(false);
	});
});

describe("Mermaid CSS → StyleSpec", () => {
	it("maps every supported property", () => {
		const w = new WarningSink();
		const s = parseMermaidCss(
			"fill:#f9f,stroke:#333,stroke-width:4px,color:#fff,stroke-dasharray:5 5,font-weight:bold,font-style:italic,font-size:12pt,opacity:0.8",
			{ warnings: w },
		);
		expect(hex(s.fill)).toBe("#FF99FF");
		expect(hex(s.stroke)).toBe("#333333");
		expect(s.strokeWidth).toBe(4);
		expect(hex(s.textColor)).toBe("#FFFFFF");
		expect(s.dash).toEqual([5, 5]);
		expect(s.bold).toBe(true);
		expect(s.italic).toBe(true);
		expect(s.fontSize).toBe(16);
		expect(s.opacity).toBe(0.8);
		expect(w.size).toBe(0);
	});

	it("clamps stroke width, font size and opacity", () => {
		const s = parseMermaidCss("stroke-width:40px,font-size:200px,opacity:3");
		expect(s.strokeWidth).toBe(12);
		expect(s.fontSize).toBe(48);
		expect(s.opacity).toBe(1);
		expect(parseMermaidCss("font-size:2px").fontSize).toBe(10);
	});

	it("font-weight numbers and none dash", () => {
		expect(parseMermaidCss("font-weight:600").bold).toBe(true);
		expect(parseMermaidCss("font-weight:400").bold).toBe(false);
		expect(parseMermaidCss("stroke-dasharray:none").dash).toEqual([]);
	});

	it("aggregates unknown properties and bad values as STYLE_IGNORED", () => {
		const w = new WarningSink();
		parseMermaidCss("rx:5,ry:5,font-family:serif,padding:3px,fill:notacolor", { warnings: w, line: 4, example: "classDef x" });
		const warning = w.get("STYLE_IGNORED");
		expect(warning?.count).toBe(5);
		expect(warning?.level).toBe("warn");
		expect(warning?.examples[0]).toBe("classDef x: rx (line 4)");
	});

	it("rgb() values keep their commas; \\, is a literal comma", () => {
		expect(splitCssDeclarations("fill:rgb(255, 0, 0),stroke:#333")).toEqual(["fill:rgb(255, 0, 0)", "stroke:#333"]);
		expect(splitCssDeclarations("fill:rgb(255\\,0\\,0)")).toEqual(["fill:rgb(255,0,0)"]);
		expect(hex(parseMermaidCss("fill:rgb(0,0,255)").fill)).toBe("#0000FF");
	});

	it("uses CSS names (not FigJam names) for Mermaid", () => {
		expect(hex(parseMermaidCss("fill:lightblue").fill)).toBe("#ADD8E6");
	});
});

describe("precedence", () => {
	it("mergeStyles: later wins property by property", () => {
		const out = mergeStyles({ fill: parseHex("#111")!, strokeWidth: 1 }, undefined, { fill: parseHex("#222")!, bold: true }, { dash: [1] });
		expect(hex(out.fill)).toBe("#222222");
		expect(out.strokeWidth).toBe(1);
		expect(out.bold).toBe(true);
		expect(out.dash).toEqual([1]);
	});

	it("theme → classDef default → classes in order → style statement → JSON fields", () => {
		const m = parseMermaid(
			"flowchart LR\nclassDef default stroke-width:1px,fill:#111\nclassDef a fill:#222,stroke-width:2px\nclassDef b fill:#333\nx:::a\ny\nclass x b\nstyle x fill:#444\nx --> y",
		);
		const g = (m as { graph: GraphModel }).graph;
		const x = g.nodes.find((n) => n.id === "x") as DNode;
		const y = g.nodes.find((n) => n.id === "y") as DNode;
		const theme = themePaint("figjam", themeRoleForNode(x), "palette");
		const jsonField = { textColor: parseHex("#555")! };
		const final = mergeStyles({ fill: theme.fill ?? undefined, stroke: theme.stroke ?? undefined }, x.style, jsonField);
		expect(hex(final.fill)).toBe("#444444"); // style statement beats classes
		expect(final.strokeWidth).toBe(2); // class a (default doesn't apply: x has classes)
		expect(hex(final.stroke)).toBe("#3DADFF"); // theme value survives where nothing overrides
		expect(hex(final.textColor)).toBe("#555555"); // JSON field on top
		expect(hex(y.style.fill)).toBe("#111111"); // classDef default for a class-less node
	});
});

describe("themes", () => {
	const nodeOf = (shape: DNode["shape"], role: DNode["role"] = "node"): Pick<DNode, "shape" | "role"> => ({ shape, role });

	it("maps nodes to theme roles", () => {
		expect(themeRoleForNode(nodeOf("rect"))).toBe("process");
		expect(themeRoleForNode(nodeOf("diam"))).toBe("decision");
		expect(themeRoleForNode(nodeOf("DIAMOND"))).toBe("decision");
		expect(themeRoleForNode(nodeOf("stadium"))).toBe("terminal");
		expect(themeRoleForNode(nodeOf("circle"))).toBe("terminal");
		expect(themeRoleForNode(nodeOf("cyl"))).toBe("datastore");
		expect(themeRoleForNode(nodeOf("h-cyl"))).toBe("datastore");
		expect(themeRoleForNode(nodeOf("text"))).toBe("text");
		expect(themeRoleForNode(nodeOf("rect", "note"))).toBe("note");
		expect(themeRoleForNode(nodeOf("rect", "start"))).toBe("pseudo");
		expect(themeRoleForNode(nodeOf("rect", "choice"))).toBe("decision");
	});

	it("figjam theme defaults", () => {
		expect(hex(themePaint("figjam", "process", "palette").fill)).toBe("#C2E5FF");
		expect(hex(themePaint("figjam", "decision", "palette").fill)).toBe("#FFECBD");
		expect(hex(themePaint("figjam", "terminal", "palette").fill)).toBe("#CDF4D3");
		expect(hex(themePaint("figjam", "datastore", "palette").fill)).toBe("#C6FAF6");
		expect(themePaint("figjam", "text", "palette")).toEqual({ fill: null, stroke: null });
		expect(hex(themePaint("figjam", "pseudo", "palette").fill)).toBe("#1E1E1E");
		expect(hex(themePaint("figjam", "ganttCrit", "palette").fill)).toBe("#FF7556");
		expect(hex(themeConnectorColor("figjam", "palette"))).toBe("#1E1E1E");
	});

	it("mono theme", () => {
		const p = themePaint("mono", "process", "palette");
		expect([hex(p.fill), hex(p.stroke)]).toEqual(["#FFFFFF", "#1E1E1E"]);
		expect(hex(themeSectionTint("mono", 3, 2, "palette"))).toBe("#F9F9F9");
	});

	it("mermaid theme: exact values in exact mode, the stated palette colors in palette mode", () => {
		const exact = themePaint("mermaid", "process", "exact");
		expect([hex(exact.fill), hex(exact.stroke)]).toEqual(["#ECECFF", "#9370DB"]);
		const pal = themePaint("mermaid", "process", "palette");
		expect([hex(pal.fill), hex(pal.stroke)]).toEqual(["#DCCCFF", "#874FFF"]);
		expect(hex(themePaint("mermaid", "note", "palette").fill)).toBe("#FFECBD");
		expect(hex(themeConnectorColor("mermaid", "exact"))).toBe("#333333");
		expect(hex(themeConnectorColor("mermaid", "palette"))).toBe("#1E1E1E");
		expect(hex(themeSectionTint("mermaid", 0, 0, "palette"))).toBe("#FFFBF0");
		expect(hex(themeSectionTint("mermaid", 0, 0, "exact"))).toBe("#FFFFDE");
		// gantt colors are snapped in palette mode
		expect(hex(themePaint("mermaid", "ganttCrit", "palette").fill)).toBe("#FF7556");
	});

	it("section tints cycle by depth, then by sibling index", () => {
		const t = (d: number, s: number) => hex(themeSectionTint("figjam", d, s, "palette"));
		expect(t(0, 0)).toBe("#F5FBFF");
		expect(t(1, 0)).toBe("#F8F5FF");
		expect(t(0, 1)).toBe("#F8F5FF");
		expect(t(2, 0)).toBe("#EBFFEE");
		expect(t(0, 8)).toBe("#F5FBFF");
		expect(t(1, 0)).not.toBe(t(0, 0));
		expect(t(0, 1)).not.toBe(t(0, 0));
	});

	it("resolveStyle defaults per kind", () => {
		expect(resolveStyle(undefined, "flowchart")).toEqual({
			theme: "figjam",
			colorMode: "palette",
			fontSize: 16,
			spacing: "normal",
			lineType: "elbowed",
			arrowhead: "open",
			maxNodeWidth: 260,
		});
		expect(resolveStyle(undefined, "state").lineType).toBe("curved");
		expect(resolveStyle({ lineType: "straight", fontSize: 20 }, "state")).toMatchObject({ lineType: "straight", fontSize: 20 });
	});

	it("thick weight is max(default × 2, 6)", () => {
		expect(thickWeight(1)).toBe(6);
		expect(thickWeight(4)).toBe(8);
	});
});
