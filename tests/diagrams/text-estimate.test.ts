import {
	charAdvanceEm,
	CJK_EM,
	EMOJI_EM,
	estimateSize,
	LINE_HEIGHT_EM,
	measureWidth,
	preWrap,
	wrapEstimate,
} from "../../src/core/diagrams/text-estimate";

describe("text estimates", () => {
	it("widths increase monotonically with text", () => {
		const base = "The quick brown fox jumps over the lazy dog 0123456789 !@#";
		let prev = 0;
		for (let i = 1; i <= base.length; i++) {
			const w = measureWidth(base.slice(0, i), 16);
			expect(w).toBeGreaterThanOrEqual(prev);
			prev = w;
		}
		expect(measureWidth("W", 16)).toBeGreaterThan(measureWidth("i", 16));
	});

	it("bold is at least as wide as medium, and bold runs count", () => {
		const s = "Bold heading text";
		expect(measureWidth(s, 16, "bold")).toBeGreaterThanOrEqual(measureWidth(s, 16, "medium"));
		const withRun = measureWidth(s, 16, "medium", [{ start: 0, end: 4, bold: true }]);
		expect(withRun).toBeGreaterThan(measureWidth(s, 16));
	});

	it("scales with font size", () => {
		expect(measureWidth("abc", 32)).toBeCloseTo(2 * measureWidth("abc", 16), 6);
	});

	it("wrap respects the width", () => {
		const text = "one two three four five six seven eight nine ten eleven twelve";
		const lines = wrapEstimate(text, 100, 16);
		expect(lines.length).toBeGreaterThan(1);
		for (const l of lines) expect(measureWidth(l, 16)).toBeLessThanOrEqual(100);
		expect(lines.join(" ")).toBe(text);
	});

	it("an overlong word breaks in the estimate", () => {
		const lines = wrapEstimate("supercalifragilisticexpialidocious", 60, 16);
		expect(lines.length).toBeGreaterThan(1);
		expect(lines.join("")).toBe("supercalifragilisticexpialidocious");
		for (const l of lines) expect(measureWidth(l, 16)).toBeLessThanOrEqual(60);
	});

	it("keeps explicit line breaks", () => {
		expect(wrapEstimate("a\nb", 0, 16)).toEqual(["a", "b"]);
		expect(estimateSize("a\nb\nc", { fontSize: 10 }).lines).toBe(3);
	});

	it("pre-wrap replaces spaces only: same length, words never split", () => {
		const text = "this connector label is long enough that it has to be wrapped onto several lines";
		const out = preWrap(text, 120, 14);
		expect(out.length).toBe(text.length);
		expect(out).not.toBe(text);
		expect(out.replace(/\n/g, " ")).toBe(text);
		for (const line of out.split("\n")) {
			if (line.includes(" ")) expect(measureWidth(line, 14)).toBeLessThanOrEqual(120);
		}
	});

	it("pre-wrap leaves a word longer than the width whole", () => {
		const text = "short incomprehensibilities end";
		const out = preWrap(text, 40, 14);
		expect(out.length).toBe(text.length);
		expect(out.split("\n")).toContain("incomprehensibilities");
	});

	it("pre-wrap never moves run offsets", () => {
		const text = "bold words here and more words after them";
		const runs = [{ start: 0, end: 10, bold: true }];
		const out = preWrap(text, 80, 14, "medium", runs);
		expect(out.slice(0, 10).replace(/\n/g, " ")).toBe("bold words");
	});

	it("CJK and emoji widths", () => {
		expect(charAdvanceEm("中".codePointAt(0)!)).toBe(CJK_EM);
		expect(charAdvanceEm("ア".codePointAt(0)!)).toBe(CJK_EM);
		expect(charAdvanceEm("😀".codePointAt(0)!)).toBe(EMOJI_EM);
		expect(measureWidth("😀", 10)).toBeCloseTo(12.5, 6);
		// ZWJ family: one glyph, not three
		expect(measureWidth("👨‍👩‍👧", 10)).toBeCloseTo(12.5, 6);
		expect(measureWidth("é", 10)).toBeCloseTo(6, 6); // other: 0.6 em
		expect(measureWidth("é", 10)).toBeCloseTo(measureWidth("e", 10), 6); // combining mark is free
	});

	it("line height is 1.21 em", () => {
		expect(LINE_HEIGHT_EM).toBe(1.21);
		expect(estimateSize("x", { fontSize: 100 }).h).toBe(121);
		expect(estimateSize("", { fontSize: 10 }).h).toBe(13);
	});

	it("estimateSize wraps to wrapWidth", () => {
		const s = estimateSize("alpha beta gamma delta epsilon zeta eta theta", { fontSize: 16, wrapWidth: 120 });
		expect(s.w).toBeLessThanOrEqual(120);
		expect(s.lines).toBeGreaterThan(1);
		expect(s.h).toBe(Math.ceil(s.lines * LINE_HEIGHT_EM * 16));
	});
});
