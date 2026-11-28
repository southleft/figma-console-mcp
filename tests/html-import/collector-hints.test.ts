/**
 * In-page design-system hints (html.md §5.3.4, §16 collector.test.ts fallback-matcher cases): the
 * specificity calculator and rule index keys, the var() matcher's cascade order (layers,
 * !important, inline, specificity, @media, inheritance), its budget, scoped palettes and the root
 * font size. Pages run in jsdom (see jsdom-runner.mjs); jsdom doesn't compute custom properties
 * from style sheets, so a stub answers them from `data-vars` (inherited up the tree) and
 * window.__vars, and `data-cs` supplies computed values the collector reads.
 */
import {
	COLLECTOR_SOURCE,
	fhRightmostKeys,
	fhSpecificity,
	fhSplitTop,
	fhVarMatcher,
	fhVarOf,
	fhWalkRules,
} from "../../src/core/html-import/collector";
import type {
	CollectorOptions,
	RawCapture,
} from "../../src/core/html-import/types";
import {
	evaluate,
	ok,
	type PageTask,
	run,
	runPages,
	type StepResult,
} from "./jsdom-page";

// biome-ignore lint/suspicious/noExplicitAny: page results are untyped JSON.
type Any = any;

function collectorOpts(over: Partial<CollectorOptions> = {}): CollectorOptions {
	return {
		roots: null,
		selectorAll: false,
		maxRoots: 40,
		maxElements: 30_000,
		maxBytes: 32 * 1024 * 1024,
		maxMs: 20_000,
		rasterizeUnsupported: true,
		imageMode: "embed",
		javascript: true,
		svgMaxBytes: 300 * 1024,
		svgTotalMaxBytes: 8 * 1024 * 1024,
		svgMaxCount: 600,
		rasterMaxCount: 30,
		imageMaxBytes: 8 * 1024 * 1024,
		pageMatcher: false,
		extraSheets: [],
		...over,
	};
}

const STUB = `
	(() => {
		const real = window.getComputedStyle.bind(window);
		window.matchMedia = (q) => ({ matches: q === "(min-width: 1px)", media: q });
		window.CSS = { supports: (c) => /display:\\s*grid/.test(c) };
		// jsdom drops !important from var() values (Chrome keeps it); restore the flag for the
		// fixture's important declarations, whose variables are named *-imp / *-loud.
		const realPriority = window.CSSStyleDeclaration.prototype.getPropertyPriority;
		window.CSSStyleDeclaration.prototype.getPropertyPriority = function (p) {
			return /var\\(--[\\w-]*(imp|loud)/.test(this.getPropertyValue(p)) ? "important" : realPriority.call(this, p);
		};
		window.getComputedStyle = (el, pseudo) => {
			const cs = real(el, pseudo);
			const attr = (e, a) => JSON.parse((e && e.getAttribute && e.getAttribute(a)) || "{}");
			const declared = attr(el, "data-cs");
			const custom = (name) => {
				for (let e = el; e && e.nodeType === 1; e = e.parentElement) {
					const v = attr(e, "data-vars");
					if (name in v) return v[name];
				}
				return (window.__vars || {})[name] || "";
			};
			return new Proxy(cs, {
				get(target, prop) {
					if (prop === "getPropertyValue")
						return (p) => (p.startsWith("--") ? custom(p) : p in declared ? declared[p] : target.getPropertyValue(p));
					const v = Reflect.get(target, prop);
					return typeof v === "function" ? v.bind(target) : v;
				},
			});
		};
		return 0;
	})()`;

const MATCHER_CSS = `
	@layer base, utilities;
	@layer base { p { color: var(--base-fg); } .imp { color: var(--base-imp) !important; } }
	@layer utilities { .u { color: var(--util-fg); } .imp { color: var(--util-imp) !important; } }
	.plain { color: var(--plain-fg); }
	@media (min-width: 1px) { .m { background-color: var(--media-bg); } }
	@media (max-width: 1px) { .m { background-color: var(--never); } }
	@supports (display: grid) { .g { background-color: var(--grid-bg); } }
	@supports (display: nope) { .g { background-color: var(--nope); } }
	#hero.card { background-color: var(--id-bg); }
	.card { background-color: var(--card-bg); padding-top: var(--pad); }
	body { color: var(--body-fg); }
	.card2 { color: var(--card-fg); }
	.lit { color: #111111; }
	.inl { color: var(--rule-fg); }
	.loud { color: var(--loud-fg) !important; }
`;

const MATCHER_BODY = `
	<p id="p1" class="u">util beats base</p>
	<p id="p2" class="u plain">unlayered beats layered</p>
	<p id="p3" class="imp u plain">important: earliest layer wins</p>
	<div id="hero" class="card m" style="padding-top: var(--inline-pad)" data-cs='{"background-color":"rgb(1, 2, 3)","padding-top":"16px"}'>hero</div>
	<div id="m1" class="m" data-cs='{"background-color":"rgb(4, 5, 6)"}'>media</div>
	<div id="g1" class="g" data-cs='{"background-color":"rgb(7, 8, 9)"}'>supports</div>
	<div class="card2"><span id="s1">inherited</span></div>
	<p id="p4" class="lit">literal</p>
	<div id="p5">from body</div>
	<p id="p6" class="inl" style="color: var(--inline-fg)">inline normal beats a rule</p>
	<p id="p7" class="loud" style="color: var(--inline-fg)">rule !important beats inline normal</p>
`;

const VARS = JSON.stringify({
	"--util-fg": "#101010",
	"--plain-fg": "#202020",
	"--base-imp": "#303030",
	"--id-bg": "#010203",
	"--inline-pad": "1rem",
	"--media-bg": "#040506",
	"--grid-bg": "#070809",
	"--card-fg": "#404040",
	"--body-fg": "#505050",
	"--inline-fg": "#606060",
	"--loud-fg": "#707070",
});

const HELPERS = [
	fhSplitTop,
	fhVarOf,
	fhSpecificity,
	fhRightmostKeys,
	fhWalkRules,
	fhVarMatcher,
]
	.map((f) => f.toString())
	.join("\n");

/** Runs fhVarMatcher in the page with `opts`, then `body(m)`. */
function matcherStep(opts: Record<string, unknown>, body: string) {
	return run(
		`(function () { var __name = function (f) { return f; };\n${HELPERS}\nconst m = fhVarMatcher(JSON.parse(${JSON.stringify(JSON.stringify(opts))}));\nreturn (${body})(m); })()`,
	);
}

const PROPS = ["color", "background-color", "padding-top"];

const TASKS: PageTask[] = [
	{
		name: "matcher",
		html: `<html><head><style>${MATCHER_CSS}</style></head><body>${MATCHER_BODY}</body></html>`,
		steps: [
			evaluate(STUB),
			evaluate(`window.__vars = ${VARS}; 0`),
			run(COLLECTOR_SOURCE(collectorOpts({ pageMatcher: true }))),
			run(COLLECTOR_SOURCE(collectorOpts())),
			matcherStep(
				{
					extraSheets: [],
					props: PROPS,
					maxMatches: 1,
					maxMs: 10_000,
					maxRules: 25_000,
				},
				`(m) => { const out = m.refsFor(document.getElementById("hero"), [["bg", "background-color"]]); return { out, partial: m.stats.partial }; }`,
			),
			matcherStep(
				{
					extraSheets: [
						{
							href: "https://cdn.example/x.css",
							text: ".extra { color: var(--extra-fg); }",
						},
					],
					props: PROPS,
					maxMatches: 100000,
					maxMs: 10_000,
					maxRules: 25_000,
				},
				`(m) => { const el = document.createElement("p"); el.className = "extra"; document.body.appendChild(el); const out = m.refsFor(el, [["c", "color"]]); el.remove(); return out; }`,
			),
		],
	},
	{
		name: "palette",
		html: `<html><head><style>
			.theme-dark { --fg: #ffffff; --bg: #000000; }
			.theme-dark .accent { --brand: #ff0000; }
		</style></head><body>
			<section id="dark" class="theme-dark" data-vars='{"--fg":"#ffffff","--bg":"#000000"}'>
				<div id="acc" class="accent" data-vars='{"--brand":"#ff0000"}'><p id="t">Text</p></div>
			</section>
			<div id="inline" style="--gap: 12px" data-vars='{"--gap":"12px"}'>Inline</div>
			<div id="same" class="theme-dark" data-vars='{}'>no diff</div>
		</body></html>`,
		steps: [
			evaluate(STUB),
			evaluate(
				`window.__vars = { "--fg": "#111111", "--bg": "#ffffff", "--brand": "#0000ff", "--gap": "8px" }; 0`,
			),
			run(COLLECTOR_SOURCE(collectorOpts())),
		],
	},
];

let R: Record<string, StepResult[]> = {};
beforeAll(() => {
	R = runPages(TASKS);
}, 120_000);

const raw = (r: StepResult | undefined): RawCapture =>
	JSON.parse(ok(r)) as RawCapture;
const byId = (cap: RawCapture, id: string): Any =>
	cap.nodes.find((n) => n.a?.id === id);

describe("specificity calculator and rule index keys (§5.3.4 steps 3–4)", () => {
	it.each([
		["*", 0],
		["p", 1],
		["p.a", 101],
		["#x", 10000],
		["#x .a > p:hover", 10201],
		["a[href^='http']", 101],
		["li:nth-child(2n+1)", 101],
		["li:nth-child(2n of .x, #y)", 10101],
		[":is(.a, #b) p", 10001],
		[":not(.a, .b.c)", 200],
		[":where(#a, .b) p", 1],
		[".a:has(> img)", 101],
		["p::before", 2],
		["p:before", 2],
		[".md\\:flex", 100],
	])("%s → %d", (sel, spec) => {
		expect(fhSpecificity(sel)).toBe(spec);
	});

	it("indexes by the rightmost compound: #id > first .class > tag; pseudo-element targets are skipped", () => {
		expect(fhRightmostKeys("nav .item > a.link.active")).toEqual({
			cls: "link",
			tag: "a",
		});
		expect(fhRightmostKeys("#hero.card")).toEqual({ id: "hero", cls: "card" });
		expect(fhRightmostKeys(".x :not(.y)")).toEqual({});
		expect(fhRightmostKeys("p::after")).toBeNull();
		expect(fhRightmostKeys("a:before")).toBeNull();
		expect(fhRightmostKeys(".md\\:flex")).toEqual({ cls: "md:flex" });
		expect(fhRightmostKeys("div > [data-x]")).toEqual({});
	});

	it("var() and top-level splitting helpers", () => {
		expect(fhVarOf("var(--a, var(--b))")).toBe("--a");
		expect(fhVarOf("var(--a) 2px")).toBeNull();
		expect(fhSplitTop("a, :is(b, c), d", ",")).toEqual(["a", ":is(b, c)", "d"]);
		expect(fhSplitTop("1px solid rgb(0, 0, 0)", " ")).toEqual([
			"1px",
			"solid",
			"rgb(0, 0, 0)",
		]);
	});
});

describe("var() matcher in a page (§5.3.4 steps 1–6)", () => {
	const cap = () => raw(R.matcher?.[2]);

	it("a later layer beats an earlier one; unlayered beats layered; !important reverses (earliest layer wins)", () => {
		expect(byId(cap(), "p1").vr).toEqual({ c: ["--util-fg", "#101010"] });
		expect(byId(cap(), "p2").vr).toEqual({ c: ["--plain-fg", "#202020"] });
		expect(byId(cap(), "p3").vr).toEqual({ c: ["--base-imp", "#303030"] });
	});

	it("specificity decides between rules; inline style beats rules; @media and @supports only when they apply", () => {
		// (Their text also inherits body's color, hence toMatchObject.)
		expect(byId(cap(), "hero").vr).toMatchObject({
			bg: ["--id-bg", "#010203"],
			pt: ["--inline-pad", "1rem"],
		});
		expect(byId(cap(), "m1").vr).toMatchObject({
			bg: ["--media-bg", "#040506"],
		});
		expect(byId(cap(), "g1").vr).toMatchObject({
			bg: ["--grid-bg", "#070809"],
		});
	});

	it("inherited color comes from the nearest ancestor's winning rule; a literal winner gives no hint", () => {
		const c = cap();
		expect(byId(c, "s1").vr).toEqual({ c: ["--card-fg", "#404040"] });
		expect(byId(c, "p4").vr).toBeUndefined();
		expect(byId(c, "p5").vr).toEqual({ c: ["--body-fg", "#505050"] });
	});

	it("inline normal beats a rule; a rule's !important beats inline normal", () => {
		expect(byId(cap(), "p6").vr).toEqual({ c: ["--inline-fg", "#606060"] });
		expect(byId(cap(), "p7").vr).toEqual({ c: ["--loud-fg", "#707070"] });
	});

	it("runs only when the driver asks (pageMatcher), and stops at its matches() budget (partial)", () => {
		expect(raw(R.matcher?.[3]).nodes.some((n) => n.vr)).toBe(false);
		expect(cap().warnings).not.toContain("VAR_ATTRIBUTION_PARTIAL");
		const budget = ok(R.matcher?.[4]);
		expect(budget.partial).toBe(true);
	});

	it("reads cross-origin sheet texts (extraSheets) without applying them", () => {
		expect(ok(R.matcher?.[5])).toEqual({ c: ["--extra-fg", ""] });
	});
});

describe("scoped palettes and the root font size (§5.3.4)", () => {
	it("records elements whose rules or inline style redefine custom properties, with their differences and the enclosing scope", () => {
		const c = raw(R.palette?.[2]);
		const dark = byId(c, "dark");
		const acc = byId(c, "acc");
		const inline = byId(c, "inline");
		expect(c.palette.scopes).toEqual([
			{
				node: dark.i,
				vars: expect.arrayContaining([
					["--fg", "#ffffff"],
					["--bg", "#000000"],
				]),
			},
			{ node: acc.i, vars: [["--brand", "#ff0000"]], up: 0 },
			{ node: inline.i, vars: [["--gap", "12px"]] },
		]);
		expect(dark.ps).toBe(0);
		expect(acc.ps).toBe(1);
		expect(byId(c, "t").ps).toBe(1);
		expect(inline.ps).toBe(2);
		// A scope whose values equal its parent's adds nothing and isn't recorded.
		expect(byId(c, "same").ps).toBeUndefined();
		expect(c.rootFontPx).toBe(16);
	});
});
