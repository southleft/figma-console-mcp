/**
 * A synthetic "Acme UI" Figma file for the Code Connect tests: a Button set
 * (variant/size/state, a gated icon swap, a label), Card (two SLOTs, one
 * found only by name), Input (an exposed Label instance), ButtonGroup (three
 * Button instances), Acme Button (web components), a screen with instances,
 * and a remote main without a parent.
 *
 * tests/fixtures/codeconnect/figma-contexts/*.json are CONTEXT_SCRIPT output
 * over this document (scripts/codeconnect/dump-figma-contexts.ts regenerates
 * them), so the mapping and emitter tests start from realistic shapes.
 */

import type { FakeFigmaOptions, FakeNodeInit } from "./fake-figma";

const VARIANT = (defaultValue: string, variantOptions: string[]) => ({ type: "VARIANT", defaultValue, variantOptions });
const BOOLEAN = (defaultValue: boolean) => ({ type: "BOOLEAN", defaultValue });
const TEXT = (defaultValue: string) => ({ type: "TEXT", defaultValue });
const SLOT = () => ({ type: "SLOT", defaultValue: "" });
const SWAP = (defaultValue: string, keys: string[]) => ({
	type: "INSTANCE_SWAP",
	defaultValue,
	preferredValues: keys.map((key) => ({ type: "COMPONENT", key })),
});

function buttonVariant(id: string, values: Record<string, string>, n: number): FakeNodeInit {
	return {
		id,
		type: "COMPONENT",
		name: Object.entries(values)
			.map(([k, v]) => `${k}=${v}`)
			.join(", "),
		key: `btn-${n}`,
		variantProperties: values,
		children: [
			{
				id: `${id.split(":")[0]}:${Number(id.split(":")[1]) + 1}`,
				type: "INSTANCE",
				name: "Icon",
				mainId: "5:1",
				visible: false,
				componentPropertyReferences: { mainComponent: "Icon#12:4", visible: "Show Icon#12:3" },
			},
			{
				id: `${id.split(":")[0]}:${Number(id.split(":")[1]) + 2}`,
				type: "TEXT",
				name: "Label",
				characters: "Button",
				componentPropertyReferences: { characters: "Label#12:5" },
			},
		],
	};
}

export const BUTTON_SET: FakeNodeInit = {
	id: "10:30",
	type: "COMPONENT_SET",
	name: "Button",
	key: "btnset",
	description: "Primary action button.",
	defaultVariantId: "10:31",
	componentPropertyDefinitions: {
		Variant: VARIANT("Primary", ["Primary", "Secondary", "Ghost"]),
		Size: VARIANT("Medium", ["Small", "Medium", "Large"]),
		State: VARIANT("Default", ["Default", "Hover", "Pressed", "Disabled", "Error", "Loading"]),
		"Show Icon#12:3": BOOLEAN(false),
		"Icon#12:4": SWAP("5:1", ["iconstar", "iconplus"]),
		"Label#12:5": TEXT("Button"),
	},
	children: [
		buttonVariant("10:31", { Variant: "Primary", Size: "Medium", State: "Default" }, 1),
		buttonVariant("10:34", { Variant: "Secondary", Size: "Medium", State: "Default" }, 2),
		buttonVariant("10:37", { Variant: "Primary", Size: "Large", State: "Disabled" }, 3),
	],
};

export const CARD: FakeNodeInit = {
	id: "10:50",
	type: "COMPONENT",
	name: "Card",
	key: "card",
	publishStatus: "UNPUBLISHED",
	componentPropertyDefinitions: {
		"Content#20:1": SLOT(),
		"Title#20:2": TEXT("Card title"),
		"Show Footer#20:3": BOOLEAN(true),
		"Footer#20:4": SLOT(),
	},
	children: [
		{ id: "10:51", type: "TEXT", name: "Title", characters: "Card title", componentPropertyReferences: { characters: "Title#20:2" } },
		{
			id: "10:52",
			type: "SLOT",
			name: "Content",
			componentPropertyReferences: { slotContentId: "Content#20:1" },
			children: [{ id: "10:53", type: "INSTANCE", name: "Badge", mainId: "10:20" }],
		},
		// No slotContentId: found through the SLOT property's name.
		{ id: "10:54", type: "SLOT", name: "Footer", componentPropertyReferences: { visible: "Show Footer#20:3" } },
	],
};

export const BADGE: FakeNodeInit = {
	id: "10:20",
	type: "COMPONENT",
	name: "Badge",
	key: "badge",
	componentPropertyDefinitions: {
		Variant: VARIANT("Neutral", ["Neutral", "Success", "Danger"]),
		"Label#21:1": TEXT("Badge"),
	},
	children: [{ id: "10:21", type: "TEXT", name: "Label", characters: "Badge", componentPropertyReferences: { characters: "Label#21:1" } }],
};

export const LABEL: FakeNodeInit = {
	id: "10:60",
	type: "COMPONENT",
	name: "Label",
	key: "labelcomp",
	componentPropertyDefinitions: { "Text#40:1": TEXT("Label"), "Required#40:2": BOOLEAN(false) },
	children: [
		{ id: "10:61", type: "TEXT", name: "Text", characters: "Label", componentPropertyReferences: { characters: "Text#40:1" } },
		{ id: "10:62", type: "TEXT", name: "*", characters: "*", componentPropertyReferences: { visible: "Required#40:2" } },
	],
};

export const INPUT_SET: FakeNodeInit = {
	id: "10:70",
	type: "COMPONENT_SET",
	name: "Input",
	key: "inputset",
	defaultVariantId: "10:71",
	componentPropertyDefinitions: {
		Size: VARIANT("Medium", ["Small", "Medium", "Large"]),
		State: VARIANT("Default", ["Default", "Focus", "Error", "Disabled"]),
		"Show Helper#30:1": BOOLEAN(true),
		"Helper Text#30:2": TEXT("Helper text"),
	},
	children: [
		{
			id: "10:71",
			type: "COMPONENT",
			name: "Size=Medium, State=Default",
			key: "input-md",
			variantProperties: { Size: "Medium", State: "Default" },
			children: [
				{
					id: "10:72",
					type: "INSTANCE",
					name: "Label",
					mainId: "10:60",
					isExposedInstance: true,
					componentProperties: { "Text#40:1": { type: "TEXT", value: "Email" }, "Required#40:2": { type: "BOOLEAN", value: false } },
				},
				{
					id: "10:73",
					type: "FRAME",
					name: "Field",
					children: [{ id: "10:74", type: "TEXT", name: "Value", characters: "you@example.com" }],
				},
				{
					id: "10:75",
					type: "TEXT",
					name: "Helper",
					characters: "Helper text",
					componentPropertyReferences: { characters: "Helper Text#30:2", visible: "Show Helper#30:1" },
				},
			],
		},
		{ id: "10:76", type: "COMPONENT", name: "Size=Large, State=Error", key: "input-lg-err", variantProperties: { Size: "Large", State: "Error" } },
	],
};

export const BUTTON_GROUP: FakeNodeInit = {
	id: "10:90",
	type: "COMPONENT_SET",
	name: "ButtonGroup",
	key: "btngroup",
	defaultVariantId: "10:91",
	componentPropertyDefinitions: { Orientation: VARIANT("Horizontal", ["Horizontal", "Vertical"]) },
	children: [
		{
			id: "10:91",
			type: "COMPONENT",
			name: "Orientation=Horizontal",
			key: "btngroup-h",
			variantProperties: { Orientation: "Horizontal" },
			children: [
				{ id: "10:92", type: "INSTANCE", name: "Button", mainId: "10:31" },
				{ id: "10:93", type: "INSTANCE", name: "Button", mainId: "10:34" },
				{ id: "10:94", type: "INSTANCE", name: "Button", mainId: "10:31" },
			],
		},
		{ id: "10:95", type: "COMPONENT", name: "Orientation=Vertical", key: "btngroup-v", variantProperties: { Orientation: "Vertical" } },
	],
};

export const ACME_BUTTON: FakeNodeInit = {
	id: "10:110",
	type: "COMPONENT_SET",
	name: "Acme Button",
	key: "acmebtn",
	defaultVariantId: "10:111",
	componentPropertyDefinitions: {
		Size: VARIANT("Medium", ["Small", "Medium", "Large"]),
		Variant: VARIANT("Primary", ["Primary", "Secondary"]),
		"Disabled#50:1": BOOLEAN(false),
		"Icon#50:2": SWAP("5:1", ["iconstar"]),
		"Label#50:3": TEXT("Button"),
	},
	children: [
		{
			id: "10:111",
			type: "COMPONENT",
			name: "Size=Medium, Variant=Primary",
			key: "acmebtn-md",
			variantProperties: { Size: "Medium", Variant: "Primary" },
			children: [
				{ id: "10:112", type: "INSTANCE", name: "Icon", mainId: "5:1", componentPropertyReferences: { mainComponent: "Icon#50:2" } },
				{ id: "10:113", type: "TEXT", name: "Label", characters: "Button", componentPropertyReferences: { characters: "Label#50:3" } },
			],
		},
	],
};

const ICONS: FakeNodeInit[] = [
	{ id: "5:1", type: "COMPONENT", name: "Icon/Star", key: "iconstar", children: [{ id: "5:3", type: "VECTOR", name: "Star" }] },
	{ id: "5:2", type: "COMPONENT", name: "Icon/Plus", key: "iconplus", children: [{ id: "5:4", type: "VECTOR", name: "Plus" }] },
];

const PROMO: FakeNodeInit = {
	id: "30:1",
	type: "COMPONENT",
	name: "Promo Banner",
	key: "promo",
	children: [{ id: "30:2", type: "TEXT", name: "Headline", characters: "Sale" }],
};

const btnProps = (variant: string, size: string, state: string, showIcon: boolean, icon: string, label: string) => ({
	Variant: { type: "VARIANT", value: variant },
	Size: { type: "VARIANT", value: size },
	State: { type: "VARIANT", value: state },
	"Show Icon#12:3": { type: "BOOLEAN", value: showIcon },
	"Icon#12:4": { type: "INSTANCE_SWAP", value: icon },
	"Label#12:5": { type: "TEXT", value: label },
});

export const SCREEN: FakeNodeInit = {
	id: "20:1",
	type: "FRAME",
	name: "Checkout",
	children: [
		{
			id: "20:2",
			type: "INSTANCE",
			name: "Button",
			mainId: "10:37",
			componentProperties: btnProps("Primary", "Large", "Disabled", true, "5:2", "Save"),
			children: [
				{ id: "I20:2;10:38", type: "INSTANCE", name: "Icon", mainId: "5:2", componentPropertyReferences: { mainComponent: "Icon#12:4", visible: "Show Icon#12:3" } },
				{ id: "I20:2;10:39", type: "TEXT", name: "Label", characters: "Save", componentPropertyReferences: { characters: "Label#12:5" } },
			],
		},
		{
			id: "20:3",
			type: "INSTANCE",
			name: "Card",
			mainId: "10:50",
			componentProperties: {
				"Title#20:2": { type: "TEXT", value: "Order" },
				"Show Footer#20:3": { type: "BOOLEAN", value: true },
				"Content#20:1": { type: "SLOT", value: "" },
				"Footer#20:4": { type: "SLOT", value: "" },
			},
			children: [
				{ id: "I20:3;10:51", type: "TEXT", name: "Title", characters: "Order", componentPropertyReferences: { characters: "Title#20:2" } },
				{
					id: "I20:3;10:52",
					type: "SLOT",
					name: "Content",
					componentPropertyReferences: { slotContentId: "Content#20:1" },
					children: [
						{
							id: "I20:3;10:53",
							type: "INSTANCE",
							name: "Badge",
							mainId: "10:20",
							componentProperties: { Variant: { type: "VARIANT", value: "Success" }, "Label#21:1": { type: "TEXT", value: "Paid" } },
						},
					],
				},
				{
					id: "I20:3;10:54",
					type: "SLOT",
					name: "Footer",
					componentPropertyReferences: { visible: "Show Footer#20:3" },
					children: [
						{
							id: "I20:3;10:55",
							type: "INSTANCE",
							name: "Button",
							mainId: "10:31",
							componentProperties: btnProps("Secondary", "Small", "Default", false, "5:1", "Details"),
						},
					],
				},
			],
		},
		{
			id: "20:4",
			type: "INSTANCE",
			name: "Promo",
			mainId: "30:1",
			children: [
				{ id: "I20:4;30:2", type: "TEXT", name: "Headline", characters: "Sale" },
				{
					id: "I20:4;30:3",
					type: "INSTANCE",
					name: "Badge",
					mainId: "10:20",
					componentProperties: { Variant: { type: "VARIANT", value: "Danger" }, "Label#21:1": { type: "TEXT", value: "-20%" } },
				},
			],
		},
		{
			id: "20:5",
			type: "INSTANCE",
			name: "Remote Button",
			mainId: "R:1",
			componentProperties: { Size: { type: "VARIANT", value: "Small" }, "Label#9:1": { type: "TEXT", value: "Go" } },
		},
	],
};

export const REMOTE_MAIN: FakeNodeInit = {
	id: "R:1",
	type: "COMPONENT",
	name: "Size=Small",
	key: "remotevariantkey",
	remote: true,
	orphan: true,
	defsThrow: true,
};

export function acmeDocument(overrides: Partial<FakeFigmaOptions> = {}): FakeFigmaOptions {
	return {
		fileName: "Acme UI",
		pages: [
			{ name: "Components", children: [...ICONS, BUTTON_SET, CARD, BADGE, LABEL, INPUT_SET, BUTTON_GROUP, ACME_BUTTON, PROMO] },
			{ name: "Screens", children: [SCREEN] },
			{ name: "Private", children: [{ id: "40:1", type: "COMPONENT", name: "_Internal", key: "internal" }] },
		],
		offPage: [REMOTE_MAIN],
		...overrides,
	};
}
