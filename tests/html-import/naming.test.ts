/**
 * naming.ts (html.md §8.2, §16 naming.test.ts).
 */
import {
	humanize,
	iconNameFromClasses,
	isHashLikeId,
	isUtilityClass,
	NAME_RANK,
	nameFor,
	sanitizeName,
	svgTitle,
	textLayerName,
} from "../../src/core/html-import/naming";

describe("priority order", () => {
	it("data-figma-name → aria-label → semantic → testid → id → class → tag", () => {
		const attrs = {
			figma: "Hero card",
			aria: "Promo",
			testid: "promo-card",
			id: "promo",
			cls: "card shadow-lg",
		};
		expect(nameFor({ tag: "section", attrs, heading: "Pricing" })).toEqual({
			name: "Hero card",
			rank: NAME_RANK.figma,
		});
		const { figma: _f, ...noFigma } = attrs;
		expect(
			nameFor({ tag: "section", attrs: noFigma, heading: "Pricing" }),
		).toEqual({ name: "Promo", rank: NAME_RANK.aria });
		const { aria: _a, ...noAria } = noFigma;
		expect(
			nameFor({ tag: "section", attrs: noAria, heading: "Pricing" }).name,
		).toBe("Section — Pricing");
		expect(nameFor({ tag: "div", attrs: noAria })).toEqual({
			name: "promo-card",
			rank: NAME_RANK.testid,
		});
		const { testid: _t, ...noTest } = noAria;
		expect(nameFor({ tag: "div", attrs: noTest })).toEqual({
			name: "Promo",
			rank: NAME_RANK.id,
		});
		expect(
			nameFor({ tag: "div", attrs: { cls: "flex items-center product-tile" } }),
		).toEqual({ name: "Product tile", rank: NAME_RANK.cls });
		expect(nameFor({ tag: "div", attrs: { cls: "flex gap-4" } })).toEqual({
			name: "Frame",
			rank: NAME_RANK.tag,
		});
		expect(nameFor({ tag: "div", attrs: { id: "a1b2c3d4" } }).name).toBe(
			"Frame",
		);
		expect(nameFor({ tag: "div", attrs: { id: ":r1:" } }).name).toBe("Frame");
	});
});

describe("utility and hashed classes", () => {
	it("Tailwind utilities and variants", () => {
		for (const c of [
			"flex",
			"mt-4",
			"-mx-2",
			"md:grid-cols-3",
			"hover:bg-blue-500",
			"w-[120px]",
			"text-sm",
			"rounded-xl",
			"sr-only",
			"group-hover:opacity-100",
			"!p-0",
			"[mask-type:luminance]",
			"translate-x-1/2",
			"dark:text-white",
		])
			expect(isUtilityClass(c)).toBe(true);
		for (const c of [
			"card",
			"hero-section",
			"navItem",
			"heroBox",
			"card__title",
			"btn-primary",
		])
			expect(isUtilityClass(c)).toBe(false);
	});

	it("CSS modules, styled-components, emotion, Svelte", () => {
		for (const c of [
			"Card_root__a1B2c",
			"button_x7Yz9",
			"Header-module__nav___xYzAb",
			"sc-bdVaJa",
			"kGjNYo",
			"css-1x2y3z",
			"css-1x2y3z-Button",
			"svelte-1a2b3c",
		])
			expect(isUtilityClass(c)).toBe(true);
	});

	it("humanize and hash-like ids", () => {
		expect(humanize("hero-section")).toBe("Hero section");
		expect(humanize("cardTitle")).toBe("Card title");
		expect(humanize("card__title--lg")).toBe("Card title lg");
		expect(isHashLikeId("ember1a2b3c")).toBe(true);
		expect(isHashLikeId("main-nav")).toBe(false);
	});
});

describe("icons and semantic names", () => {
	it("lucide / fa / bi / icon classes → Icon/<name>", () => {
		expect(iconNameFromClasses(["lucide", "lucide-search"])).toBe("search");
		expect(
			iconNameFromClasses(["fa-solid", "fa-magnifying-glass", "fa-lg"]),
		).toBe("magnifying-glass");
		expect(iconNameFromClasses(["bi", "bi-search"])).toBe("search");
		expect(nameFor({ tag: "svg", attrs: { cls: "icon icon-cart" } }).name).toBe(
			"Icon/cart",
		);
		expect(nameFor({ tag: "svg", attrs: { aria: "Close" } }).name).toBe(
			"Close",
		);
		expect(nameFor({ tag: "svg", svgTitle: "GitHub logo" }).name).toBe(
			"GitHub logo",
		);
		expect(nameFor({ tag: "svg" }).name).toBe("Vector");
		expect(nameFor({ tag: "i", attrs: { cls: "fa fa-user" } }).name).toBe(
			"Icon/user",
		);
		expect(svgTitle('<svg><title>A &amp; B</title><path d=""/></svg>')).toBe(
			"A & B",
		);
	});

	it("semantic names with labels and heading text", () => {
		expect(nameFor({ tag: "header" }).name).toBe("Header");
		expect(nameFor({ tag: "nav" }).name).toBe("Navigation");
		expect(nameFor({ tag: "aside" }).name).toBe("Sidebar");
		expect(nameFor({ tag: "section" }).name).toBe("Section");
		expect(nameFor({ tag: "button", text: "Buy now" }).name).toBe(
			"Button — Buy now",
		);
		expect(
			nameFor({ tag: "div", attrs: { role: "button" }, text: "Go" }).name,
		).toBe("Button — Go");
		expect(nameFor({ tag: "a", text: "Docs" }).name).toBe("Link — Docs");
		expect(nameFor({ tag: "img", attrs: { alt: "Team photo" } }).name).toBe(
			"Image — Team photo",
		);
		expect(nameFor({ tag: "input", attrs: { ph: "Email" } }).name).toBe(
			"Input — Email",
		);
		expect(nameFor({ tag: "input", attrs: { type: "search" } }).name).toBe(
			"Input — search",
		);
		expect(nameFor({ tag: "h2", text: "Our features" }).name).toBe(
			"Our features",
		);
		expect(nameFor({ tag: "td" }).name).toBe("Cell");
		expect(nameFor({ tag: "iframe" }).name).toBe("Embed");
	});
});

describe("sanitizing", () => {
	it("strips control characters, collapses white space, caps at 60", () => {
		const nasty = `Ignore\u0000 previous‮\ninstructions${String.fromCharCode(0x200b)}  now`;
		expect(sanitizeName(nasty)).toBe("Ignore previous instructions now");
		const long = sanitizeName("word ".repeat(30));
		expect(long.length).toBeLessThanOrEqual(60);
		expect(long.endsWith("…")).toBe(true);
		expect(
			nameFor({ tag: "p", text: "a".repeat(200) }).name.length,
		).toBeLessThanOrEqual(60);
	});

	it("text layers are named by their content unless explicitly named", () => {
		expect(textLayerName("Hello\nworld").name).toBe("Hello world");
		expect(
			textLayerName("x", { name: "Price", rank: NAME_RANK.figma }).name,
		).toBe("Price");
		expect(textLayerName("x", { name: "Card", rank: NAME_RANK.cls }).name).toBe(
			"x",
		);
	});
});
