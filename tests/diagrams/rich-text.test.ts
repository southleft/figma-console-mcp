import { DiagramError, WarningSink } from "../../src/core/diagrams/errors";
import { decodeLabel, isAllowedLink, unquoteLabel, type LabelOptions } from "../../src/core/diagrams/rich-text";

function md(raw: string, warnings = new WarningSink()) {
	return decodeLabel(raw, { source: "mermaid", markdown: true, maxLength: 1000, warnings });
}
function plain(raw: string, warnings = new WarningSink()) {
	return decodeLabel(raw, { source: "mermaid", maxLength: 1000, warnings });
}
function json(raw: string, markdown = false) {
	return decodeLabel(raw, { source: "json", markdown, maxLength: 1000 });
}

/** The emphasized substrings of a decoded label (adjacent runs with the flag merged). */
function emphasized(r: ReturnType<typeof md>, kind: "bold" | "italic"): string[] {
	const ranges: Array<[number, number]> = [];
	for (const x of r.runs ?? []) {
		if (!x[kind]) continue;
		const last = ranges[ranges.length - 1];
		if (last && last[1] === x.start) last[1] = x.end;
		else ranges.push([x.start, x.end]);
	}
	return ranges.map(([s, e]) => r.text.slice(s, e));
}

describe("entities", () => {
	it("decodes decimal and named entity codes", () => {
		expect(plain("#quot;hi#quot; #35; #9829; #59; #infin; #amp; #lt;b#gt; #rarr; #hellip;").text).toBe(
			'"hi" # ♥ ; ∞ & <b> → …',
		);
		expect(plain("a#nbsp;b").text).toBe("a b");
	});

	it("leaves unknown names as typed with ENTITY_UNKNOWN", () => {
		const w = new WarningSink();
		expect(plain("x #bogus; y", w).text).toBe("x #bogus; y");
		expect(w.get("ENTITY_UNKNOWN")?.level).toBe("info");
	});

	it("a decoded entity is never markup: #lt;b#gt; stays text, #42; is not a delimiter", () => {
		const r = md("#42;x#42;");
		expect(r.text).toBe("*x*");
		expect(r.runs).toBeUndefined();
		expect(plain("#lt;b#gt;bold?").runs).toBeUndefined();
	});

	it("keeps a decoded nbsp when trimming", () => {
		expect(plain("#nbsp;x").text).toBe(" x");
	});
});

describe("line breaks", () => {
	it.each(["a<br>b", "a<br/>b", "a<br />b", "a<BR>b", "a<Br/>b"])("%s becomes a newline", (raw) => {
		expect(plain(raw).text).toBe("a\nb");
	});

	it("literal \\n becomes a newline with NEWLINE_ESCAPE_CONVERTED", () => {
		const w = new WarningSink();
		expect(plain("a\\nb", w).text).toBe("a\nb");
		expect(w.has("NEWLINE_ESCAPE_CONVERTED")).toBe(true);
	});

	it("\\\\n stays literal", () => {
		const w = new WarningSink();
		expect(plain("a\\\\nb", w).text).toBe("a\\\\nb");
		expect(w.has("NEWLINE_ESCAPE_CONVERTED")).toBe(false);
	});

	it("trims each line", () => {
		expect(plain("  one  <br>   two  ").text).toBe("one\ntwo");
		expect(md("  first line\n    second line  ").text).toBe("first line\nsecond line");
	});
});

describe("markdown strings", () => {
	it("bold, italic and nested runs", () => {
		const r = md("**bold** and *it* and __b2__ and _i2_ and **outer *inner* outer**");
		expect(r.text).toBe("bold and it and b2 and i2 and outer inner outer");
		expect(emphasized(r, "bold")).toEqual(["bold", "b2", "outer inner outer"]);
		expect(emphasized(r, "italic")).toEqual(["it", "i2", "inner"]);
	});

	it("***x*** is bold and italic", () => {
		const r = md("***x***");
		expect(r).toEqual({ text: "x", runs: [{ start: 0, end: 1, bold: true, italic: true }] });
	});

	it("offsets index the text after entity and <br> decoding", () => {
		const r = md("#quot;a#quot;<br>**b** #9829; *c*");
		expect(r.text).toBe('"a"\nb ♥ c');
		expect(emphasized(r, "bold")).toEqual(["b"]);
		expect(emphasized(r, "italic")).toEqual(["c"]);
		expect(r.runs?.[0]).toEqual({ start: 4, end: 5, bold: true });
	});

	it.each(["get_user_by_id", "a_b_c.ts"])("keeps intraword underscores in %s", (s) => {
		const r = md(s);
		expect(r.text).toBe(s);
		expect(r.runs).toBeUndefined();
	});

	it("snake_case and _real italic_", () => {
		const r = md("snake_case and _real italic_");
		expect(r.text).toBe("snake_case and real italic");
		expect(emphasized(r, "italic")).toEqual(["real italic"]);
	});

	it("2*3*4 italicizes the 3 (CommonMark)", () => {
		const r = md("2*3*4");
		expect(r.text).toBe("234");
		expect(emphasized(r, "italic")).toEqual(["3"]);
	});

	it("\\* and \\_ escapes give literal characters", () => {
		expect(md("\\*not\\*").text).toBe("*not*");
		expect(md("\\*not\\*").runs).toBeUndefined();
		expect(md("\\_x\\_").text).toBe("_x_");
	});

	it("unmatched delimiters stay literal", () => {
		expect(md("a * b").text).toBe("a * b");
		expect(md("**open").text).toBe("**open");
		expect(md("* list").runs).toBeUndefined();
	});

	it("follows the rule of three", () => {
		// CommonMark: *foo**bar* → <em>foo**bar</em>
		const r = md("*foo**bar*");
		expect(r.text).toBe("foo**bar");
		expect(emphasized(r, "italic")).toEqual(["foo**bar"]);
	});

	it("keeps real newlines inside markdown strings", () => {
		expect(md("**a**\nb").text).toBe("a\nb");
	});

	it("stays linear on long delimiter-heavy input", () => {
		const t0 = Date.now();
		const r = decodeLabel("*a ".repeat(3000), { source: "mermaid", markdown: true, maxLength: 100_000 });
		expect(r.text.length).toBeGreaterThan(0);
		expect(Date.now() - t0).toBeLessThan(2000);
	});
});

describe("plain labels", () => {
	it("never get emphasis runs", () => {
		for (const s of ["**x**", "_y_", "2*3*4", "get_user_by_id"]) {
			expect(plain(s).text).toBe(s);
			expect(plain(s).runs).toBeUndefined();
		}
	});

	it("<b>/<i>/<strong>/<em> become runs", () => {
		const r = plain("<b>bold</b> <i>it</i> <strong>s</strong> <em>e</em> <b><i>both</i></b>");
		expect(r.text).toBe("bold it s e both");
		expect(emphasized(r, "bold")).toEqual(["bold", "s", "both"]);
		expect(emphasized(r, "italic")).toEqual(["it", "e", "both"]);
	});

	it("other tags are stripped with HTML_STRIPPED; text stays", () => {
		const w = new WarningSink();
		expect(plain('<span style="color:red">x</span> <u>y</u>', w).text).toBe("x y");
		expect(w.get("HTML_STRIPPED")?.count).toBe(4);
	});

	it("comparisons are not tags", () => {
		expect(plain("1 < 2 and 3 > 2").text).toBe("1 < 2 and 3 > 2");
		expect(plain("a <- b").text).toBe("a <- b");
	});

	it("fa: icons are stripped with ICON_IGNORED", () => {
		const w = new WarningSink();
		expect(plain("fa:fa-car Car", w).text).toBe("Car");
		expect(plain("Go fab:fa-github now", w).text).toBe("Go now");
		expect(plain("sofa:fa-x", w).text).toBe("sofa:fa-x");
		expect(w.get("ICON_IGNORED")?.count).toBe(2);
	});
});

describe("JSON labels", () => {
	it("are literal by default", () => {
		for (const s of ["get_user_by_id", "2*3*4", "**x**", "#quot;", "<b>x</b>"]) {
			const r = json(s);
			expect(r.text).toBe(s);
			expect(r.runs).toBeUndefined();
		}
	});

	it("support \\n and <br> line breaks", () => {
		expect(json("a\\nb<br>c\nd").text).toBe("a\nb\nc\nd");
	});

	it("apply CommonMark rules with markdown: true", () => {
		const r = json("**x** get_user_by_id 2*3*4", true);
		expect(r.text).toBe("x get_user_by_id 234");
		expect(emphasized(r, "bold")).toEqual(["x"]);
		expect(emphasized(r, "italic")).toEqual(["3"]);
	});
});

describe("length and helpers", () => {
	it("an over-length label is LIMIT_EXCEEDED naming the line", () => {
		const opts: LabelOptions = { source: "mermaid", maxLength: 300, line: 7, what: "edge label" };
		let caught: unknown;
		try {
			decodeLabel("x".repeat(301), opts);
		} catch (e) {
			caught = e;
		}
		expect(caught).toBeInstanceOf(DiagramError);
		const e = caught as DiagramError;
		expect(e.code).toBe("LIMIT_EXCEEDED");
		expect(e.line).toBe(7);
		expect(e.message).toBe("Line 7: this edge label is 301 characters after decoding; the limit is 300.");
	});

	it("counts length after decoding", () => {
		expect(() => decodeLabel("#9829;".repeat(300), { source: "mermaid", maxLength: 300 })).not.toThrow();
	});

	it("unquoteLabel recognizes quoted and markdown strings", () => {
		expect(unquoteLabel(' "a b" ')).toEqual({ body: "a b", quoted: true, markdown: false });
		expect(unquoteLabel('"`**x**`"')).toEqual({ body: "**x**", quoted: true, markdown: true });
		expect(unquoteLabel("plain")).toEqual({ body: "plain", quoted: false, markdown: false });
	});

	it("isAllowedLink accepts http, https and mailto only", () => {
		expect(isAllowedLink("https://example.com/a?b=c")).toBe(true);
		expect(isAllowedLink("http://x.y")).toBe(true);
		expect(isAllowedLink("mailto:a@b.co")).toBe(true);
		expect(isAllowedLink("javascript:alert(1)")).toBe(false);
		expect(isAllowedLink("data:text/html,x")).toBe(false);
		expect(isAllowedLink("ftp://x")).toBe(false);
	});

	it("handles emoji and surrogate pairs with correct offsets", () => {
		const r = md("😀 **b**");
		expect(r.text).toBe("😀 b");
		expect(r.runs).toEqual([{ start: 3, end: 4, bold: true }]);
	});
});
