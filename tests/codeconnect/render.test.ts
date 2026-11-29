/**
 * Static template renderer (spec §4.14): renderProp parity, accessors, nested
 * templates, slots, find*, unsupported constructs, limits, and the golden
 * round trip.
 */

import * as ts from "typescript";
import type { LoadedConfig } from "../../src/core/codeconnect/config";
import { emitTemplate } from "../../src/core/codeconnect/emit-template";
import { bridgeMap } from "../../src/core/codeconnect/figma-context";
import { renderTemplate, virtualInstanceFromContext } from "../../src/core/codeconnect/render";
import { parseCodeConnectSource } from "../../src/core/codeconnect/scan";
import type { CapturedInstance, CodeConnectDoc } from "../../src/core/codeconnect/types";
import { fakeConnector, makeFigma } from "./fake-figma";
import { acmeDocument } from "./figma-doc";
import { goldenCases } from "./goldens";
import { figmaUrl } from "./helpers";

// Some tests spawn real child processes or read whole fixture repos; under a loaded CI
// machine the default 5 s per test is too tight. Timing assertions inside stay explicit.
jest.setTimeout(60_000);

const cfg: LoadedConfig = {
	path: "figma.config.json",
	projectDir: ".",
	cc: {},
	legacy: false,
	effective: { parser: "react", parserSource: "config", include: ["**/*.figma.ts"], includeSource: "config", exclude: [], label: "React", labelSource: "config" },
	issues: [],
};

function doc(body: string, nodeId = "1:1", file = "src/T.figma.ts"): CodeConnectDoc {
	const r = parseCodeConnectSource(file, `// url=${figmaUrl(nodeId)}\nimport figma from 'figma'\nconst instance = figma.selectedInstance\n${body}`, { cfg, root: "/r" });
	if (r.docs.length !== 1) throw new Error("expected one doc");
	return r.docs[0];
}

function cap(over: Partial<CapturedInstance> = {}): CapturedInstance {
	return { id: "9:1", name: "Thing", path: [], visible: true, kind: "instance", main: { id: "1:2", name: "Thing", key: "thing", remote: false, set: null }, props: {}, refs: {}, nested: [], texts: [], slots: [], ...over };
}

const none = { resolveDoc: () => null, language: "jsx" };
const render = (body: string, c: CapturedInstance = cap(), ctx: Parameters<typeof renderTemplate>[2] = none) => renderTemplate(doc(body), c, ctx);
const ex = (example: string) => `export default { example: figma.code\`${example}\` }`;

describe("renderProp parity", () => {
	it("renderProp parity table (true, false, undefined, '', quotes/newlines, number, sections)", () => {
		const r = render(
			[
				"const s = instance.getSlot('Content')",
				"const one = instance.getInstanceSwap('Icon')",
				ex(
					"<X${figma.helpers.react.renderProp('t', true)}${figma.helpers.react.renderProp('f', false)}${figma.helpers.react.renderProp('u', undefined)}${figma.helpers.react.renderProp('e', '')}${figma.helpers.react.renderProp('q', 'say \"hi\"\\nnow')}${figma.helpers.react.renderProp('n', 3)}${figma.helpers.react.renderProp('slot', s)} />",
				),
			].join("\n"),
		);
		expect(r.status).toBe("rendered");
		expect(r.code).toBe('<X t q="say \\"hi\\"\\nnow" n={3} slot={{/* Slot: Content */}} />');
		expect(r.approximations).toEqual([{ kind: "slot-placeholder", note: "Slot Content is shown as a placeholder; Dev Mode shows a slot reference here." }]);
	});
});

describe("accessors", () => {
	const c = cap({
		props: {
			Size: { type: "VARIANT", value: "Huge" },
			Checked: { type: "VARIANT", value: "Yes" },
			Disabled: { type: "BOOLEAN", value: true },
			Label: { type: "TEXT", value: "Save" },
		},
	});

	it("getEnum unmapped → omitted; getBoolean on BOOLEAN and boolean-like VARIANT; getString of VARIANT/TEXT", () => {
		const r = render(
			[
				"const size = instance.getEnum('Size', { Small: 'sm', Large: 'lg' })",
				"const checked = instance.getBoolean('Checked')",
				"const disabled = instance.getBoolean('Disabled')",
				"const inverted = instance.getBoolean('Disabled', { true: undefined, false: true })",
				"const label = instance.getString('Label')",
				"const sizeName = instance.getString('Size')",
				ex("<B${figma.helpers.react.renderProp('size', size)}${figma.helpers.react.renderProp('checked', checked)}${figma.helpers.react.renderProp('disabled', disabled)}${figma.helpers.react.renderProp('inv', inverted)} data-size=\"${sizeName}\">${label}</B>"),
			].join("\n"),
			c,
		);
		expect(r.code).toBe('<B checked disabled data-size="Huge">Save</B>');
		expect(r.approximations).toEqual([]);
	});

	it("a property the capture doesn't have is a missing-capture approximation", () => {
		const r = render(["const x = instance.getString('Nope')", ex("<A>${x}</A>")].join("\n"), c);
		expect(r.code).toBe("<A></A>");
		expect(r.approximations[0].kind).toBe("missing-capture");
	});
});

describe("nested templates", () => {
	const iconDoc = doc(["const name = instance.getString('Name')", "export default { example: figma.code`<Icon name=\"${name}\" />`, imports: ['import { Icon } from \"@acme/icons\"', 'import { Shared } from \"@acme/ui\"'] }"].join("\n"), "5:1", "src/Icon.figma.ts");
	const withIcon = (on: boolean, connected = true) =>
		cap({
			props: { "Show Icon": { type: "BOOLEAN", value: on } },
			nested: [cap({ id: "9:2", name: "Icon", main: { id: "5:1", name: "Icon/Star", key: "star", remote: false, set: null }, refs: { mainComponent: "Icon" }, props: { Name: { type: "TEXT", value: connected ? "star" : "x" } } })],
		});
	const body = [
		"const icon = instance.getBoolean('Show Icon') ? instance.getInstanceSwap('Icon') : undefined",
		"let iconCode",
		"if (icon && icon.type === 'INSTANCE') {",
		"  iconCode = icon.executeTemplate().example",
		"}",
		"export default { example: figma.code`<Button${figma.helpers.react.renderProp('icon', iconCode)} />`, imports: ['import { Button } from \"@acme/ui\"', 'import { Shared } from \"@acme/ui\"'] }",
	].join("\n");

	it("getInstanceSwap gated; nested executeTemplate renders the child doc; imports hoisted/deduped", () => {
		const ctx = { resolveDoc: (m: CapturedInstance["main"]) => (m?.id === "5:1" ? iconDoc : null), language: "jsx" };
		const on = render(body, withIcon(true), ctx);
		expect(on.code).toBe('<Button icon={<Icon name="star" />} />');
		expect(on.imports).toEqual(['import { Icon } from "@acme/icons"', 'import { Shared } from "@acme/ui"', 'import { Button } from "@acme/ui"']);
		expect(on.approximations).toEqual([]);
		const off = render(body, withIcon(false), ctx);
		expect(off.code).toBe("<Button />");
	});

	it("unconnected nested instance → {/* Unmapped: Icon/Star — no Code Connect */}, approximation unconnected-nested, never <Star />", () => {
		const r = render(body, withIcon(true), none);
		expect(r.code).toBe("<Button icon={/* Unmapped: Icon/Star — no Code Connect */ undefined} />");
		// Copy-pasteable: valid TSX, and not an empty object literal (found live: icon={{/* … */}}).
		const sf = ts.createSourceFile("s.tsx", `const x = ${r.code};`, ts.ScriptTarget.Latest, false, ts.ScriptKind.TSX);
		expect((sf as unknown as { parseDiagnostics: unknown[] }).parseDiagnostics).toEqual([]);
		expect(r.code).not.toContain("<Star");
		expect(r.approximations).toEqual([{ kind: "unconnected-nested", note: "Icon/Star has no Code Connect; shown as a comment." }]);
		expect(r.unmapped).toEqual(["Icon/Star"]);
		const html = render(body, withIcon(true), { resolveDoc: () => null, language: "html" });
		expect(html.code).toContain("<!-- Unmapped: Icon/Star — no Code Connect -->");
		const swift = render(body, withIcon(true), { resolveDoc: () => null, language: "swift" });
		expect(swift.code).toContain("/* Unmapped: Icon/Star — no Code Connect */");
	});

	it("a hostile component name can't close the placeholder comment", () => {
		const c = withIcon(true);
		c.nested[0].main = { id: "5:9", name: "Evil */ } <script> -->", key: "e", remote: false, set: null };
		const r = render(body, c, none);
		expect(r.code).toBe("<Button icon={/* Unmapped: Evil * / } <script> -- > — no Code Connect */ undefined} />");
	});
});

describe("slots", () => {
	const badgeDoc = doc("export default { example: figma.code`<Badge />` }", "10:20", "src/Badge.figma.ts");
	const c = cap({ slots: [{ name: "Content", prop: "Content", children: [cap({ id: "9:5", name: "Badge", main: { id: "10:20", name: "Badge", key: "badge", remote: false, set: null } })] }] });

	it("getSlot → {/* Slot: Content */} placeholder (slot-placeholder); expandSlots renders connected children (expanded-slot); executeTemplate() on a slot result is unsupported", () => {
		const body = ["const content = instance.getSlot('Content')", ex("<Card>${content}</Card>")].join("\n");
		const r = render(body, c);
		expect(r.code).toBe("<Card>{/* Slot: Content */}</Card>");
		expect(r.approximations.map((a) => a.kind)).toEqual(["slot-placeholder"]);
		const expanded = render(body, c, { resolveDoc: (m) => (m?.id === "10:20" ? badgeDoc : null), language: "jsx", expandSlots: true });
		expect(expanded.code).toBe("<Card><Badge /></Card>");
		expect(expanded.approximations.map((a) => a.kind)).toEqual(["expanded-slot"]);
		const bad = render(["const content = instance.getSlot('Content')", "const x = content.executeTemplate()", ex("${x}")].join("\n"), c);
		expect(bad.status).toBe("unsupported");
		expect(bad.unsupportedAt).toEqual({ line: 5, construct: ".executeTemplate()" });
		const conn = render(["const content = instance.getSlot('Content')", ex("${content.connectedInstances.length}")].join("\n"), c);
		expect(conn.code).toBe("1");
	});
});

describe("find*", () => {
	const deep = cap({
		nested: [
			cap({ id: "9:2", name: "Header", path: ["Top"], texts: [{ name: "Title", path: [], characters: "Inner title" }], nested: [cap({ id: "9:3", name: "Avatar", path: [] })] }),
			cap({ id: "9:4", name: "Header", path: ["Bottom"] }),
		],
		texts: [{ name: "Title", path: ["Top"], characters: "Hello" }],
	});

	it("findInstance/findText with path and traverseInstances; missing layer → ErrorHandle guarded by type === 'INSTANCE'", () => {
		const r = render(
			[
				"const t = instance.findText('Title')",
				"const inner = instance.findText('Title', { traverseInstances: true, path: ['Header'] })",
				"const bottom = instance.findInstance('Header', { path: ['Bottom'] })",
				"const avatar = instance.findInstance('Avatar')",
				"const deepAvatar = instance.findInstance('Avatar', { traverseInstances: true })",
				"const missing = instance.findInstance('Nope')",
				"const label = missing.type === 'INSTANCE' ? missing.getString('Text') : 'fallback'",
				ex("${t.textContent}|${bottom.type}|${avatar.type}|${deepAvatar.type}|${label}|${missing.type}"),
			].join("\n"),
			deep,
		);
		expect(r.status).toBe("rendered");
		expect(r.code).toBe("Hello|INSTANCE|ERROR|INSTANCE|fallback|ERROR");
		const unguarded = render(["const missing = instance.findInstance('Nope')", "const x = missing.getString('Text')", ex("${x}")].join("\n"), deep);
		expect(unguarded.status).toBe("error");
		expect(unguarded.notes[0]).toMatch(/missing layer/);
	});

	it("findConnectedInstances list interpolation; raw boolean/undefined interpolation → raw-interpolation", () => {
		const itemDoc = doc("const l = instance.getString('Label')\nexport default { example: figma.code`<Item>${l}</Item>`, id: 'item' }", "3:1", "src/Item.figma.ts");
		const items = cap({
			nested: ["A", "B"].map((l, i) => cap({ id: `8:${i}`, name: "Item", main: { id: "3:1", name: "Item", key: "item", remote: false, set: null }, props: { Label: { type: "TEXT", value: l } } })),
		});
		const ctx = { resolveDoc: (m: CapturedInstance["main"]) => (m?.id === "3:1" ? itemDoc : null), language: "jsx" };
		const r = render(["const items = instance.findConnectedInstances((node) => node.codeConnectId() === 'item').map((node) => node.executeTemplate().example)", ex("<List>${items}</List>")].join("\n"), items, ctx);
		expect(r.code).toBe("<List><Item>A</Item><Item>B</Item></List>");
		expect(r.approximations).toEqual([]);
		const all = render(["const items = instance.findConnectedInstances(() => true)", ex("${items.length}")].join("\n"), items, ctx);
		expect(all.code).toBe("2");
		const raw = render(ex("${true}|${false}|${undefined}"));
		expect(raw.code).toBe("true||");
		expect(raw.approximations.map((a) => a.kind)).toEqual(["raw-interpolation", "raw-interpolation", "raw-interpolation"]);
	});
});

describe("unsupported constructs and limits", () => {
	it.each([
		["function declarations", "function f() { return 1 }", "function declaration"],
		["loops", "for (const x of []) {}", "loop"],
		["require('x')", "const lodash = require('lodash')", "require('lodash')"],
		["eval", "const x = eval('1')", "eval"],
		["computed member access", "const k = 'a'\nconst x = instance[k]", "computed member access"],
		["spread", "const x = [...[1]]", "spread"],
		["helper imports", "import { h } from './helpers'", "import of a helper module"],
		["arithmetic", "const x = 1 + 2", "operator +"],
		["direct arrow calls", "const f = (x) => f(x)\nconst y = f(1)", "call of f()"],
	])("%s → unsupported with line", (_name, stmt, construct) => {
		const r = render(`${stmt}\n${ex("x")}`);
		expect(r.status).toBe("unsupported");
		expect(r.unsupportedAt?.construct).toBe(construct);
		expect(r.unsupportedAt?.line).toBeGreaterThanOrEqual(4);
		expect(r.code).toBeUndefined();
	});

	it("legacy formats and batch template data are unsupported", () => {
		const legacy = { ...doc(ex("x")), format: "react-parser" as const };
		expect(renderTemplate(legacy, cap(), none).status).toBe("unsupported");
		expect(render(`const v = figma.batch.size\n${ex("x")}`).unsupportedAt?.construct).toBe("figma.batch (batch templates)");
	});

	it("step limit and cycle guard", () => {
		const arr = `[${Array.from({ length: 300 }, () => "0").join(",")}]`;
		const heavy = render([`const a = ${arr}`, "const b = a.map((x) => a.map((y) => y))", ex("${b.length}")].join("\n"));
		expect(heavy.status).toBe("error");
		expect(heavy.notes[0]).toMatch(/evaluation steps/);

		const self = doc(["const again = instance.executeTemplate().example", ex("<Loop>${again}</Loop>")].join("\n"), "1:1", "src/Loop.figma.ts");
		const c = cap({ main: { id: "1:2", name: "Loop", key: "loop", remote: false, set: null } });
		const r = renderTemplate(self, c, { resolveDoc: () => self, language: "jsx" });
		expect(r.status).toBe("rendered");
		expect(r.code).toBe("<Loop>{/* Loop: nested too deeply */}</Loop>");
		expect(r.approximations.map((a) => a.kind)).toEqual(["nested-content"]);
	});
});

describe("round trip", () => {
	it("every golden template renders against default and non-default virtual instances with only slot-placeholder/unconnected-nested approximations", () => {
		for (const g of goldenCases().filter((c) => c.plan.status === "generated")) {
			const content = emitTemplate(g.plan, g.ctx);
			const d = parseCodeConnectSource(`src/${g.file}`, content, { cfg, root: "/r" }).docs[0];
			const variants: Array<Record<string, string>> = [{}];
			for (const p of g.figma.properties) if (p.type === "VARIANT") for (const o of p.options ?? []) variants.push({ [p.base]: o });
			for (const v of variants) {
				const r = renderTemplate(d, virtualInstanceFromContext(g.figma, v), { resolveDoc: () => null, language: g.language });
				expect({ name: g.name, v, status: r.status, notes: r.notes }).toEqual({ name: g.name, v, status: "rendered", notes: [] });
				for (const a of r.approximations) expect(["slot-placeholder", "unconnected-nested"]).toContain(a.kind);
			}
		}
	});

	it("goldens render real captured instances from the screen", async () => {
		const { figma } = makeFigma(acmeDocument());
		const { instances } = await bridgeMap(fakeConnector(figma), { ids: ["20:1"], maxInstances: 10, includeNested: false });
		const goldens = new Map(goldenCases().map((g) => [g.name, parseCodeConnectSource(`src/${g.file}`, emitTemplate(g.plan, g.ctx), { cfg, root: "/r" }).docs[0]]));
		const resolveDoc = (m: CapturedInstance["main"]) => (m?.set?.id === "10:30" ? (goldens.get("button") ?? null) : m?.id === "10:50" ? (goldens.get("card") ?? null) : null);
		const button = renderTemplate(goldens.get("button") as CodeConnectDoc, instances[0], { resolveDoc, language: "jsx" });
		expect(button.code).toBe('<Button variant="primary" size="lg" disabled icon={/* Unmapped: Icon/Plus — no Code Connect */ undefined}>Save</Button>');
		expect(button.imports).toEqual(['import { Button } from "@acme/ui"']);
		const card = renderTemplate(goldens.get("card") as CodeConnectDoc, instances[1], { resolveDoc, language: "jsx", expandSlots: true });
		expect(card.code).toBe('<Card title="Order" footer={<Button variant="secondary" size="sm">Details</Button>}>\n  {/* Unmapped: Badge — no Code Connect */}\n</Card>');
		expect(card.approximations.map((a) => a.kind).sort()).toEqual(["expanded-slot", "expanded-slot", "unconnected-nested"]);
	});

	it("web components: content for a named CEM slot carries slot=\"name\" (HTML puts children without it in the default slot); no empty wrapper when unset", () => {
		const g = goldenCases().find((c) => c.name === "acme-button");
		if (!g) throw new Error("acme-button golden missing");
		const content = emitTemplate(g.plan, g.ctx);
		expect(content).not.toContain("<!-- slot:");
		const d = parseCodeConnectSource(`src/${g.file}`, content, { cfg, root: "/r" }).docs[0];
		const iconDoc = parseCodeConnectSource("src/acme-icon.figma.ts", `// url=${figmaUrl("5:1")}\nimport figma from 'figma'\nexport default { example: figma.code\`<acme-icon name="star"></acme-icon>\` }`, { cfg, root: "/r" }).docs[0];
		const resolveDoc = (m: CapturedInstance["main"]) => (m?.id === "5:1" ? iconDoc : null);
		const props = {
			Size: { type: "VARIANT" as const, value: "Large" },
			Variant: { type: "VARIANT" as const, value: "Primary" },
			Disabled: { type: "BOOLEAN" as const, value: false },
			Label: { type: "TEXT" as const, value: "Save" },
		};
		const icon = cap({ id: "9:2", name: "Icon", main: { id: "5:1", name: "Icon/Star", key: "iconstar", remote: false, set: null }, refs: { mainComponent: "Icon" } });
		const withIcon = renderTemplate(d, cap({ name: "Acme Button", props, nested: [icon] }), { resolveDoc, language: "html" });
		expect(withIcon).toMatchObject({ status: "rendered", approximations: [] });
		expect(withIcon.code).toBe('<acme-button size="lg">\n  <span slot="icon"><acme-icon name="star"></acme-icon></span>\n  Save\n</acme-button>');
		// The label stays a plain child: it belongs in the default slot.
		const noIcon = renderTemplate(d, cap({ name: "Acme Button", props }), { resolveDoc, language: "html" });
		expect(noIcon.code).toBe('<acme-button size="lg">\n  \n  Save\n</acme-button>');
		expect(noIcon.code).not.toContain("<span");
	});

	it("a named SLOT property and odd slot names: wrapped, attribute-escaped, template-safe; the default slot stays plain", () => {
		const content = parseCodeConnectSource(
			"src/x-panel.figma.ts",
			(() => {
				const g = goldenCases().find((c) => c.name === "acme-button");
				if (!g) throw new Error("acme-button golden missing");
				const slotProp = { name: "Footer#1:2", base: "Footer", type: "SLOT" as const };
				const plan = {
					...g.plan,
					bindings: [
						{ kind: "slot" as const, figma: slotProp, target: { slot: 'foot"er`${x}' } },
						{ kind: "slot" as const, figma: { ...slotProp, name: "Body#1:3", base: "Body" }, target: { slot: "" } },
					],
					unmatchedFigma: [],
				};
				return emitTemplate(plan as typeof g.plan, g.ctx);
			})(),
			{ cfg, root: "/r" },
		);
		const d = content.docs[0];
		expect(d.issues).toEqual([]);
		expect(d.template).toContain("footer ? figma.code`<span slot=\"foot&quot;er\\`\\${x}\">${footer}</span>` : ''");
		expect(d.template).toContain("  ${body ?? ''}");
		const r = renderTemplate(d, cap({ name: "Acme Button", slots: [{ prop: "Footer", name: "Footer", children: [] }, { prop: "Body", name: "Body", children: [] }] }), { resolveDoc: () => null, language: "html" });
		expect(r.status).toBe("rendered");
		expect(r.code).toBe('<acme-button>\n  <span slot="foot&quot;er`${x}"><!-- Slot: Footer --></span>\n  <!-- Slot: Body -->\n</acme-button>');
	});
});

// ---------------------------------------------------------------------------
// Review fixes: work is charged when values are built; prototype names
// ---------------------------------------------------------------------------

describe("resource bounds and prototype-safe property reads", () => {
	/** `const a0 = [figma.code`x`]; const aI = [a(I-1), a(I-1)]` — 3 steps per level, 2^N pieces. */
	const doubling = (n: number, tail: string) =>
		["const a0 = [figma.code`x`]", ...Array.from({ length: n }, (_, i) => `const a${i + 1} = [a${i}, a${i}]`), tail].join("\n");

	it("exponentially nested arrays are refused as they are built, not after", () => {
		const started = Date.now();
		const r = render(doubling(26, ex("${a26}")));
		expect(r.status).toBe("error");
		expect(r.notes.join(" ")).toMatch(/snippet pieces|evaluation steps/);
		// Measured at ~30 ms; the old renderer took seconds and gigabytes here. Generous for loaded CI.
		expect(Date.now() - started).toBeLessThan(30_000);
	});

	it("values that are built but never exported are charged too", () => {
		const held = Array.from({ length: 8 }, (_, k) => `const t${k} = figma.code\`\${a24}\``).join("\n");
		const r = render(doubling(24, `${held}\n${ex("ok")}`));
		expect(r.status).toBe("error");
	});

	it("doubling plain strings stops at the output cap", () => {
		const lines = ["const s0 = 'abcdefgh'", ...Array.from({ length: 28 }, (_, i) => `const s${i + 1} = \`\${s${i}}\${s${i}}\``), "const big = s28.toUpperCase()", ex("ok")];
		const r = render(lines.join("\n"));
		expect(r.status).toBe("error");
		expect(r.notes.join(" ")).toMatch(/larger than 64 KB/);
	});

	it("a property named like an Object.prototype member reads as missing, never as the prototype function", () => {
		for (const name of ["toString", "constructor", "valueOf", "hasOwnProperty", "__proto__"]) {
			const b = render(`const b = instance.getBoolean('${name}')\n${ex("<X${figma.helpers.react.renderProp('b', b)} />")}`);
			expect({ name, status: b.status, code: b.code }).toEqual({ name, status: "rendered", code: "<X />" });
			expect(b.approximations.map((a) => a.kind)).toContain("missing-capture");
			const s = render(`const s = instance.getString('${name}')\n${ex("<X s=\"${s}\" />")}`);
			expect({ name, code: s.code }).toEqual({ name, code: '<X s="" />' });
		}
		// An own property with such a name still reads normally.
		const own = render(`const s = instance.getString('toString')\n${ex("${s}")}`, cap({ props: { toString: { type: "TEXT", value: "hi" } } }));
		expect(own.code).toBe("hi");
	});
});
