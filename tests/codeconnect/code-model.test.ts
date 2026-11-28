/**
 * Code side of the mapping: React props from source, web components from a
 * Custom Elements Manifest, discovery and import specifiers (spec §4.10).
 */

import * as fs from "node:fs";
import * as path from "node:path";
import {
	cemCodeModel,
	discoverCodeComponent,
	importStatement,
	mapImportPath,
	reactCodeModel,
	litWrapperTarget,
	reactExports,
	resolveImportFrom,
	sourceToRepoPath,
	withLitWrapperProps,
} from "../../src/core/codeconnect/code-model";
import { loadConfig, loadConfigs } from "../../src/core/codeconnect/config";
import { createNodeFsPort, type FsPort } from "../../src/core/codeconnect/fs-port";
import { scanRepo } from "../../src/core/codeconnect/scan";
import type { FigmaComponentContext } from "../../src/core/codeconnect/types";
import { cleanupTempDirs, copyFixture, FILE_KEY, FIXTURES, makeTempDir, writeFiles } from "./helpers";

// Some tests spawn real child processes or read whole fixture repos; under a loaded CI
// machine the default 5 s per test is too tight. Timing assertions inside stay explicit.
jest.setTimeout(60_000);

let nodeFs: FsPort;
beforeAll(async () => {
	nodeFs = await createNodeFsPort();
});
afterEach(() => cleanupTempDirs());

const read = (rel: string) => fs.readFileSync(path.join(FIXTURES, rel), "utf8");
const byName = (m: ReturnType<typeof reactCodeModel>, n: string) => m.props.find((p) => p.name === n);

describe("reactCodeModel", () => {
	it("exports (named, default, export { X as Y }, forwardRef, memo); picks the export matching the Figma name", () => {
		const src = [
			"import * as React from 'react'",
			"function Inner() { return null }",
			"export function Alpha() { return null }",
			"export const Beta = React.forwardRef<HTMLDivElement, BetaProps>((props, ref) => null)",
			"const Gamma = memo(function Gamma() { return null })",
			"export { Gamma as Delta, Inner }",
			"export default function Epsilon() { return null }",
			"export type { Foo } from './foo'",
			"export * from './bar'",
		].join("\n");
		expect(reactExports(src)).toEqual([
			{ name: "Alpha", local: "Alpha", kind: "named" },
			{ name: "Beta", local: "Beta", kind: "named" },
			{ name: "Delta", local: "Gamma", kind: "named" },
			{ name: "Inner", local: "Inner", kind: "named" },
			{ name: "Epsilon", local: "Epsilon", kind: "default" },
		]);
		expect(reactCodeModel(src, { figmaName: "Components/Delta" }).componentName).toBe("Delta");
		expect(reactCodeModel(src, { figmaName: "Beta" }).componentName).toBe("Beta");
		expect(reactCodeModel(src, { figmaName: "Nope" }).componentName).toBe("Epsilon");
		expect(reactCodeModel(src, { figmaName: "Nope" }).exportKind).toBe("default");
		expect(reactCodeModel(src, { figmaName: "Nope", exportName: "Alpha" }).componentName).toBe("Alpha");
		expect(reactExports("const X = () => null\nexport default memo(X)")).toEqual([{ name: "X", local: "X", kind: "default" }]);
		expect(reactExports("export const A = 1, B = 2")[0].name).toBe("A");
		// Only a PascalCase export, no name match and no default → low confidence.
		expect(reactCodeModel("export function Widget() { return null }", { figmaName: "Card" }).confidence).toBe("low");
	});

	it("cva enums + defaults; TS literal unions; booleans; string/number/node props; | undefined stripped; children via member/PropsWithChildren", () => {
		const button = reactCodeModel(read("repo-react/src/components/Button.tsx"), { figmaName: "Button", path: "src/components/Button.tsx" });
		expect(button.componentName).toBe("Button");
		expect(button.exportKind).toBe("named");
		expect(byName(button, "variant")).toMatchObject({ kind: "enum", values: ["primary", "secondary", "ghost"] });
		expect(byName(button, "size")).toMatchObject({ kind: "enum", values: ["sm", "md", "lg"], default: "md" });
		expect(byName(button, "loading")).toMatchObject({ kind: "boolean", default: false });
		expect(byName(button, "icon")).toMatchObject({ kind: "node" });
		expect(button.props.map((p) => p.name).sort()).toEqual(["icon", "loading", "size", "variant"]);
		expect(button.acceptsChildren).toBe(true);
		expect(button.confidence).toBe("high");
		expect(button.sourcePath).toBe("src/components/Button.tsx");

		const card = reactCodeModel(read("repo-react/src/components/Card.tsx"), { figmaName: "Card" });
		expect(card.props).toEqual([
			{ name: "title", kind: "string", typeText: "string" },
			{ name: "footer", kind: "node", typeText: "ReactNode" },
		]);
		expect(card.acceptsChildren).toBe(true);

		const src = [
			"type Tone = 'info' | 'warn'",
			"interface ChipProps extends PropsWithChildren<{ dense?: boolean }> {",
			"  tone?: Tone | undefined",
			"  count?: number | null",
			"  label: string",
			"  onClose?: () => void",
			"  className?: string",
			"  render?: (x: Record<string, number>) => React.ReactElement<{ a: string }>",
			"  avatar?: React.ReactElement | null",
			"  cols?: 1 | 2 | 3",
			"}",
			"export function Chip({ tone = 'info', count = 0, label, cols = 2 }: ChipProps) { return null }",
		].join("\n");
		const chip = reactCodeModel(src, { figmaName: "Chip" });
		expect(byName(chip, "tone")).toMatchObject({ kind: "enum", values: ["info", "warn"], default: "info" });
		expect(byName(chip, "count")).toMatchObject({ kind: "number", default: 0 });
		expect(byName(chip, "label")).toMatchObject({ kind: "string" });
		expect(byName(chip, "dense")).toMatchObject({ kind: "boolean" });
		expect(byName(chip, "avatar")).toMatchObject({ kind: "node" });
		expect(byName(chip, "render")).toMatchObject({ kind: "other" });
		expect(byName(chip, "cols")).toMatchObject({ kind: "enum", values: ["1", "2", "3"], default: 2 });
		expect(byName(chip, "onClose")).toBeUndefined();
		expect(byName(chip, "className")).toBeUndefined();
		expect(chip.acceptsChildren).toBe(true);
	});

	it('ComponentProps<"button"> → nativeProps disabled, aria-invalid; ComponentProps<"input"> → disabled, checked, required, readOnly; ComponentProps<typeof X.Root> → none', () => {
		const button = reactCodeModel(read("repo-react/src/components/Button.tsx"), { figmaName: "Button" });
		expect(button.nativeElement).toBe("button");
		expect(button.nativeProps).toEqual(["disabled", "aria-invalid"]);
		const input = reactCodeModel(read("repo-react/src/components/Input.tsx"), { figmaName: "Input" });
		expect(input.nativeElement).toBe("input");
		expect(input.nativeProps).toEqual(["disabled", "checked", "required", "readOnly", "aria-invalid"]);
		expect(input.acceptsChildren).toBe(false);
		expect(byName(input, "size")).toMatchObject({ kind: "enum", default: "md" });
		expect(byName(input, "helperText")).toMatchObject({ kind: "string" });
		const radix = reactCodeModel(
			"import * as P from '@radix-ui/react-switch'\nexport function Switch(props: React.ComponentProps<typeof P.Root>) { return null }",
			{ figmaName: "Switch" },
		);
		expect(radix.nativeElement).toBeUndefined();
		expect(radix.nativeProps).toEqual([]);
		const attrs = reactCodeModel(
			"export interface TAProps extends React.TextareaHTMLAttributes<HTMLTextAreaElement> { rows?: number }\nexport const TA = ({ rows }: TAProps) => null",
			{ figmaName: "TA" },
		);
		expect(attrs.nativeElement).toBe("textarea");
		expect(attrs.nativeProps).toEqual(["disabled", "required", "readOnly", "aria-invalid"]);
		const div = reactCodeModel("export function Box(props: React.HTMLAttributes<HTMLDivElement>) { return null }", { figmaName: "Box" });
		expect(div.nativeElement).toBe("div");
		expect(div.nativeProps).toEqual(["aria-invalid"]);
		const omitted = reactCodeModel(
			"type P = Omit<React.ComponentProps<'input'>, 'checked' | 'readOnly'> & { x?: string }\nexport function I(props: P) { return null }",
			{ figmaName: "I" },
		);
		expect(omitted.nativeProps).toEqual(["disabled", "required", "aria-invalid"]);
	});

	it("destructuring defaults and defaultProps; multi-component file isolation", () => {
		const src = [
			"export interface MenuProps { variant?: 'plain' | 'boxed'; open?: boolean; title?: string }",
			"export interface MenuItemProps { tone?: 'neutral' | 'danger'; label?: string; inset?: boolean }",
			"export function Menu({ variant = 'boxed', title = 'Menu' }: MenuProps) { return null }",
			"export function MenuItem({ tone, label }: MenuItemProps) { return null }",
			"MenuItem.defaultProps = { tone: 'neutral', inset: true }",
		].join("\n");
		const menu = reactCodeModel(src, { figmaName: "Menu" });
		expect(menu.props.map((p) => p.name).sort()).toEqual(["open", "title", "variant"]);
		expect(byName(menu, "variant")?.default).toBe("boxed");
		expect(byName(menu, "title")?.default).toBe("Menu");
		const item = reactCodeModel(src, { figmaName: "Menu/MenuItem" });
		expect(item.componentName).toBe("MenuItem");
		expect(item.props.map((p) => p.name).sort()).toEqual(["inset", "label", "tone"]);
		expect(byName(item, "tone")?.default).toBe("neutral");
		expect(byName(item, "inset")?.default).toBe(true);
	});

	it("comments and strings don't confuse it", () => {
		const src = [
			"// export function Fake() {}",
			"const s = 'export function AlsoFake() {}'",
			"export interface LinkProps {",
			"  /** Don't use `}` in docs: { */",
			"  href: string // the target, e.g. '}'",
			"  external?: boolean",
			"}",
			"export const Link = ({ href }: LinkProps) => null",
		].join("\n");
		const m = reactCodeModel(src, { figmaName: "Link" });
		expect(reactExports(src).map((e) => e.name)).toEqual(["Link"]);
		// The regex-based adherence helper stops at the `}` inside the doc comment; the
		// tokenized member parse still finds both props.
		expect(m.props.map((p) => [p.name, p.kind]).sort()).toEqual([
			["external", "boolean"],
			["href", "string"],
		]);
	});
});

describe("@lit/react wrappers", () => {
	const cem = JSON.parse(read("repo-wc/custom-elements.json"));
	const wrapper = "'use client';\nimport { createComponent } from '@lit/react';\nimport { AcmeButton as WebButton } from '@acme/wc/button';\nimport React from 'react';\nexport const Button = createComponent({ react: React, tagName: 'acme-button', elementClass: WebButton });\n";

	it("finds the element class through an import alias, and a literal tagName", () => {
		expect(litWrapperTarget(wrapper)).toEqual({ className: "AcmeButton", tagName: "acme-button" });
		// Altitude's form: the tagName comes from a registry call, so only the class is known.
		const registry = wrapper.replace("tagName: 'acme-button'", "tagName: elementMap.get(WebButton.el)");
		expect(litWrapperTarget(registry)).toEqual({ className: "AcmeButton" });
		expect(litWrapperTarget("export const Button = () => null;")).toBeNull();
		expect(litWrapperTarget("import { createComponent } from 'other';\nexport const B = createComponent({ elementClass: X });")).toBeNull();
	});

	it("takes the props, slots and children from the element's CEM entry, keeping the React identity", () => {
		const base = reactCodeModel(wrapper, { figmaName: "Button", path: "src/Button.tsx" });
		expect(base.props).toEqual([]);
		const m = withLitWrapperProps(base, wrapper, cem, "Button");
		expect(m).not.toBeNull();
		expect(m?.framework).toBe("react");
		expect(m?.componentName).toBe("Button");
		expect(m?.props.map((p) => p.name)).toEqual(["size", "disabled", "variant"]);
		expect(m?.slots).toEqual(["", "icon"]);
		expect(m?.acceptsChildren).toBe(true);
		expect(m?.confidence).toBe("high");
		expect(withLitWrapperProps(base, wrapper, { modules: [] }, "Button")).toBeNull();
	});

	it("follows an aliased createComponent import", () => {
		const aliased = wrapper.replace("import { createComponent } from '@lit/react'", "import { createComponent as wrapLit } from '@lit/react'").replace("= createComponent(", "= wrapLit(");
		expect(litWrapperTarget(aliased, "Button")).toEqual({ className: "AcmeButton", tagName: "acme-button" });
	});

	it("discovery reads a wrapper found by an existing doc through the manifest, or says to pass one", async () => {
		const root = copyFixture("repo-react");
		// Turn the doc's source (src/components/Badge.tsx) into an @lit/react wrapper.
		fs.writeFileSync(path.join(root, "src/components/Badge.tsx"), wrapper.replace("export const Button", "export const Badge"));
		const cfg = await loadConfig(nodeFs, root, ".");
		const index = await scanRepo({ fs: nodeFs, root, configs: [cfg] });
		const opts = { nodeKey: `${FILE_KEY}:10:20`, label: "React" };
		const bare = await discoverCodeComponent(nodeFs, root, cfg, index, "Badge", opts);
		expect(bare.model?.props).toEqual([]);
		expect(bare.notes.join(" ")).toMatch(/wraps the custom element AcmeButton with @lit\/react/);
		const withCem = await discoverCodeComponent(nodeFs, root, cfg, index, "Badge", { ...opts, manifestJson: read("repo-wc/custom-elements.json") });
		expect(withCem.model?.props.map((p) => p.name)).toEqual(["size", "disabled", "variant"]);
		expect(withCem.model?.discoveredBy).toBe("existing-doc");
	});
});

describe("cemCodeModel", () => {
	const cem = JSON.parse(read("repo-wc/custom-elements.json"));

	it("CEM attributes vs fields, slots, defaults", () => {
		const m = cemCodeModel(cem, { figmaName: "Acme Button" });
		expect(m).not.toBeNull();
		expect(m?.framework).toBe("web-components");
		expect(m?.tagName).toBe("acme-button");
		expect(m?.componentName).toBe("AcmeButton");
		expect(m?.props).toEqual([
			{ name: "size", kind: "enum", values: ["sm", "md", "lg"], attribute: "size", default: "md", typeText: "'sm' | 'md' | 'lg'" },
			{ name: "disabled", kind: "boolean", attribute: "disabled", default: false, typeText: "boolean" },
			{ name: "variant", kind: "enum", values: ["primary", "secondary"], attribute: "variant", default: "primary", typeText: "'primary' | 'secondary'" },
		]);
		expect(m?.slots).toEqual(["", "icon"]);
		expect(m?.acceptsChildren).toBe(true);
		expect(cemCodeModel(cem, { figmaName: "x", tagName: "acme-button" })?.tagName).toBe("acme-button");
		expect(cemCodeModel(cem, { figmaName: "Nothing" })).toBeNull();
		const fieldsOnly = {
			modules: [
				{
					declarations: [
						{
							kind: "class",
							name: "XTag",
							tagName: "x-tag",
							members: [
								{ kind: "field", name: "tone", attribute: "tone", type: { text: "'a' | 'b' | undefined" } },
								{ kind: "field", name: "secret", privacy: "private", attribute: "secret" },
								{ kind: "field", name: "noAttr", type: { text: "string" } },
								{ kind: "field", name: "isOpen", attribute: "is-open", type: { text: "boolean" }, default: "true" },
							],
						},
					],
				},
			],
		};
		expect(cemCodeModel(fieldsOnly, { figmaName: "Tag" })?.props).toEqual([
			{ name: "tone", kind: "enum", values: ["a", "b"], attribute: "tone", typeText: "'a' | 'b' | undefined" },
			{ name: "isOpen", kind: "boolean", attribute: "is-open", default: true, typeText: "boolean" },
		]);
	});
});

describe("discovery and import specifiers", () => {
	it("existing-doc wins, pairing, ambiguity → candidates", async () => {
		const root = copyFixture("repo-react");
		const cfg = await loadConfig(nodeFs, root, ".");
		const index = await scanRepo({ fs: nodeFs, root, configs: [cfg] });
		// Badge.figma.ts has // source=src/components/Badge.tsx.
		const viaDoc = await discoverCodeComponent(nodeFs, root, cfg, index, "Badge", { nodeKey: `${FILE_KEY}:10:20`, label: "React" });
		expect(viaDoc.model?.componentName).toBe("Badge");
		expect(viaDoc.model?.discoveredBy).toBe("existing-doc");
		expect(viaDoc.model?.sourcePath).toBe("src/components/Badge.tsx");

		// importPaths' static prefix (src/components) is the candidate folder.
		const paired = await discoverCodeComponent(nodeFs, root, cfg, index, "Forms/Input");
		expect(paired.model?.componentName).toBe("Input");
		expect(paired.model?.discoveredBy).toBe("exact");
		expect(paired.model?.confidence).toBe("medium");

		writeFiles(root, {
			"src/components/forms/Card.tsx": "export interface CardProps { title?: string }\nexport function Card({ title }: CardProps) { return null }",
		});
		const ambiguous = await discoverCodeComponent(nodeFs, root, cfg, index, "Card");
		expect(ambiguous.model).toBeUndefined();
		expect(ambiguous.candidates.map((c) => c.path).sort()).toEqual(["src/components/Card.tsx", "src/components/forms/Card.tsx"]);
		expect(ambiguous.notes[0]).toMatch(/Several components named Card/);

		const none = await discoverCodeComponent(nodeFs, root, cfg, index, "Tooltip");
		expect(none.model).toBeUndefined();
		expect(none.candidates).toEqual([]);
	});

	it("web components: custom-elements.json in the project is used", async () => {
		const root = copyFixture("repo-wc");
		const cfg = await loadConfig(nodeFs, root, ".");
		const r = await discoverCodeComponent(nodeFs, root, cfg, null, "Acme Button");
		expect(r.model?.tagName).toBe("acme-button");
		expect(r.model?.discoveredBy).toBe("cem");
		const inline = await discoverCodeComponent(nodeFs, root, cfg, null, "Acme Button", { manifestJson: read("repo-wc/custom-elements.json") });
		expect(inline.model?.tagName).toBe("acme-button");
	});

	it("import resolution order: explicit → importPaths → package.json → relative", async () => {
		const root = copyFixture("repo-react");
		const cfg = await loadConfig(nodeFs, root, ".");
		const button = reactCodeModel(read("repo-react/src/components/Button.tsx"), { figmaName: "Button", path: "src/components/Button.tsx" });
		expect(await resolveImportFrom(nodeFs, root, cfg, button, { importFrom: "@acme/ui/button" })).toEqual({ importFrom: "@acme/ui/button", importSource: "explicit" });
		expect(await resolveImportFrom(nodeFs, root, cfg, button)).toEqual({ importFrom: "@acme/ui", importSource: "config" });

		const pkgRoot = makeTempDir();
		writeFiles(pkgRoot, {
			"package.json": JSON.stringify({ name: "@acme/kit", exports: { ".": { import: "./src/index.ts" } } }),
			"src/components/Button.tsx": "export function Button() { return null }",
			"figma.config.json": JSON.stringify({ codeConnect: { include: ["figma/**/*.figma.ts"] } }),
		});
		const pkgCfg = await loadConfig(nodeFs, pkgRoot, ".");
		const m = { ...button, sourcePath: "src/components/Button.tsx" };
		expect(await resolveImportFrom(nodeFs, pkgRoot, pkgCfg, m)).toEqual({ importFrom: "@acme/kit", importSource: "package" });

		const relRoot = makeTempDir();
		writeFiles(relRoot, { "lib/Button.tsx": "export function Button() { return null }", "package.json": JSON.stringify({ name: "app", main: "dist/index.js" }) });
		const relCfg = await loadConfig(nodeFs, relRoot, ".");
		const rel = await resolveImportFrom(nodeFs, relRoot, relCfg, { ...button, sourcePath: "lib/Button.tsx" }, { outputPath: "figma/Button.figma.ts" });
		expect(rel).toEqual({ importFrom: "../lib/Button", importSource: "relative", warning: expect.stringMatching(/relative import/) });

		expect(importStatement(button, "@acme/ui", "config")).toBe('import { Button } from "@acme/ui"');
		expect(importStatement({ ...button, exportKind: "default" }, "@acme/ui", "config")).toBe('import Button from "@acme/ui"');
		const wc = cemCodeModel(JSON.parse(read("repo-wc/custom-elements.json")), { figmaName: "Acme Button" });
		if (!wc) throw new Error("no wc model");
		expect(importStatement(wc, "@acme/wc", "package")).toBeUndefined();
		expect(importStatement(wc, "@acme/wc/button.js", "explicit")).toBe('import "@acme/wc/button.js"');
		expect(() => importStatement(button, 'x"; alert(1); "', "explicit")).toThrow(/quote/);
	});

	it("mapImportPath mirrors the CLI; sourceToRepoPath maps repo URLs back to paths", () => {
		expect(mapImportPath("src/components/Button.tsx", { "src/components/*": "@acme/ui" })).toBe("@acme/ui");
		expect(mapImportPath("src/components/Button.tsx", { "components/*": "@ui/*" })).toBe("@ui/Button");
		expect(mapImportPath("src/other/Button.tsx", { "components/*": "@ui/*" })).toBeNull();
		expect(sourceToRepoPath("https://github.com/acme/ui/blob/main/src/components/Badge.tsx", "x.figma.ts")).toEqual(["src/components/Badge.tsx"]);
		expect(sourceToRepoPath("https://gitlab.com/acme/ui/-/blob/dev/src/A.tsx", "x")).toEqual(["src/A.tsx"]);
		expect(sourceToRepoPath("https://dev.azure.com/o/p/_git/r?path=/src/A.tsx&branch=main", "x")).toEqual(["src/A.tsx"]);
		expect(sourceToRepoPath("../outside.tsx", "a.figma.ts")).toEqual([]);
		expect(sourceToRepoPath("Badge.tsx", "src/components/Badge.figma.ts")).toEqual(["Badge.tsx", "src/components/Badge.tsx"]);
	});

	it("monorepo packages/*/src/components is a default candidate folder", async () => {
		const root = makeTempDir();
		writeFiles(root, {
			"package.json": JSON.stringify({ name: "mono", private: true }),
			"packages/web/src/components/Avatar.tsx": "export interface AvatarProps { size?: 'sm' | 'lg' }\nexport function Avatar(p: AvatarProps) { return null }",
			"packages/web/src/components/Avatar.stories.tsx": "export default {}",
		});
		const { configs } = await loadConfigs(nodeFs, root, "auto");
		const r = await discoverCodeComponent(nodeFs, root, configs[0], null, "Avatar");
		expect(r.model?.sourcePath).toBe("packages/web/src/components/Avatar.tsx");
	});

	it("ambiguity is resolved by mapped-prop score when one candidate clearly wins", async () => {
		const root = makeTempDir();
		writeFiles(root, {
			"package.json": JSON.stringify({ name: "x", dependencies: { react: "18" } }),
			"src/components/Tag.tsx": "export interface TagProps { size?: 'sm' | 'md' | 'lg'; tone?: 'info' | 'danger'; removable?: boolean }\nexport function Tag(p: TagProps) { return null }",
			"src/components/legacy/Tag.tsx": "export function Tag() { return null }",
		});
		const cfg = await loadConfig(nodeFs, root, ".");
		const figmaCtx = {
			fileKey: FILE_KEY,
			nodeId: "1:1",
			type: "COMPONENT_SET",
			name: "Tag",
			key: "k",
			remote: false,
			publishStatus: "unknown",
			properties: [
				{ name: "Size", base: "Size", type: "VARIANT", defaultValue: "Medium", options: ["Small", "Medium", "Large"] },
				{ name: "Tone", base: "Tone", type: "VARIANT", defaultValue: "Info", options: ["Info", "Danger"] },
				{ name: "Removable#1:1", base: "Removable", type: "BOOLEAN", defaultValue: false },
			],
			variantCount: 6,
			descendants: [],
			descendantsTruncated: false,
			layerNames: [],
			resolvedFrom: "set",
			source: "bridge",
		} as FigmaComponentContext;
		const r = await discoverCodeComponent(nodeFs, root, cfg, null, "Tag", {
			figma: figmaCtx,
			mappingOptions: { omitDefaultValues: true, nestedInstances: "connected", overrides: [] },
		});
		expect(r.model?.sourcePath).toBe("src/components/Tag.tsx");
		expect(r.candidates.map((c) => [c.path, c.score])).toEqual([
			["src/components/Tag.tsx", 3],
			["src/components/legacy/Tag.tsx", 0],
		]);
	});
});
