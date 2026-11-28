/**
 * Small builders for design-system tests (not a test file): FrameSpecRoots by hand, and probe
 * design-system payloads shaped like PROBE_SCRIPT's output.
 */
import type {
	EffectSpec,
	FrameSpec,
	FrameSpecRoot,
	ProbeCollection,
	ProbeDesignSystem,
	ProbeVariable,
	ProbeVariableValue,
	ResolvedDesignSystem,
	RGBA,
	SpecNode,
	TextRun,
	TextSpec,
} from "../../src/core/html-import/types";

let seq = 0;

export function rgba(r: number, g: number, b: number, a = 1): RGBA {
	return { r: r / 255, g: g / 255, b: b / 255, a };
}

export function frameNode(over: Partial<FrameSpec> = {}): FrameSpec {
	seq++;
	return {
		type: "FRAME",
		id: `f0:n${seq}`,
		name: `Frame ${seq}`,
		tag: "div",
		box: { x: 0, y: 0, w: 200, h: 100 },
		flow: "in",
		fills: [],
		clips: false,
		padding: { top: 0, right: 0, bottom: 0, left: 0 },
		children: [],
		...over,
	};
}

export function run(over: Partial<TextRun> = {}): TextRun {
	return {
		start: 0,
		end: 5,
		fontStack: ["Inter"],
		weight: 400,
		italic: false,
		size: 16,
		lineHeight: { unit: "PIXELS", value: 24 },
		letterSpacing: 0,
		color: rgba(17, 24, 39),
		decoration: "NONE",
		textCase: "ORIGINAL",
		...over,
	};
}

export function textNode(
	runs: TextRun[],
	over: Partial<TextSpec> = {},
): TextSpec {
	seq++;
	return {
		type: "TEXT",
		id: `f0:n${seq}`,
		name: `Text ${seq}`,
		tag: "p",
		box: { x: 0, y: 0, w: 100, h: 24 },
		flow: "in",
		characters: "Hello",
		runs,
		align: "LEFT",
		autoResize: "HEIGHT",
		...over,
	};
}

export function shadow(
	x: number,
	y: number,
	radius: number,
	spread: number,
	color: RGBA,
): EffectSpec {
	return { type: "DROP_SHADOW", color, offset: { x, y }, radius, spread };
}

export function rootOf(
	children: SpecNode[],
	over: Partial<FrameSpecRoot> = {},
	rootOver: Partial<FrameSpec> = {},
): FrameSpecRoot {
	return {
		frameIndex: 0,
		name: "example.com — 1440",
		viewport: {
			width: 1440,
			height: 900,
			name: "1440",
			deviceScaleFactor: 1,
			mobile: false,
		},
		root: frameNode({
			id: "f0:n0",
			name: "Page",
			isRoot: true,
			box: { x: 0, y: 0, w: 1440, h: 900 },
			children,
			...rootOver,
		}),
		svgs: [],
		zOrder: "chrome",
		layoutFallbacks: {},
		stats: {
			layers: 1,
			text: 0,
			images: 0,
			vectors: 0,
			rasters: 0,
			autoLayoutFrames: 0,
			gridFrames: 0,
			absoluteFrames: 0,
		},
		truncated: false,
		...over,
	};
}

export function collection(
	id: string,
	name: string,
	modes: string[] = ["Default"],
	defaultIndex = 0,
): ProbeCollection {
	return {
		id,
		name,
		modes: modes.map((m, i) => ({ modeId: `${id}:m${i}`, name: m })),
		defaultModeId: `${id}:m${defaultIndex}`,
		remote: false,
	};
}

/** A variable with one value per mode of its collection (same value everywhere unless given). */
export function variable(
	col: ProbeCollection,
	name: string,
	type: ProbeVariable["type"],
	values: ProbeVariableValue | ProbeVariableValue[],
	over: Partial<ProbeVariable> = {},
): ProbeVariable {
	const list = Array.isArray(values) ? values : col.modes.map(() => values);
	const byMode: Record<string, ProbeVariableValue> = {};
	col.modes.forEach((m, i) => {
		byMode[m.modeId] = (list[i] ?? list[0]) as ProbeVariableValue;
	});
	return {
		id: over.id ?? `VariableID:${col.id}/${name}`,
		key: `key-${name}`,
		name,
		collectionId: col.id,
		type,
		scopes: ["ALL_SCOPES"],
		web: null,
		remote: false,
		hidden: false,
		values: byMode,
		...over,
	};
}

export function probeDs(
	collections: ProbeCollection[],
	variables: ProbeVariable[],
	over: Partial<ProbeDesignSystem> = {},
): ProbeDesignSystem {
	return {
		variables,
		collections,
		libraries: [],
		textStyles: [],
		effectStyles: [],
		libraryImported: 0,
		libraryFailed: 0,
		notes: [],
		...over,
	};
}

export function dsOptions(
	over: Partial<ResolvedDesignSystem> = {},
): ResolvedDesignSystem {
	return {
		mode: "bind",
		sources: ["local"],
		allowLibraryImport: false,
		colorTolerance: 1,
		lengthTolerance: 0.5,
		bindSizes: false,
		bindOnNameMatch: false,
		textStyles: true,
		effectStyles: true,
		modes: [],
		maxLibraryVariables: 500,
		...over,
	};
}

/** {r,g,b,a} 0–1 floats as the probe emits a COLOR literal. */
export function figmaColor(
	r: number,
	g: number,
	b: number,
	a = 1,
): { r: number; g: number; b: number; a: number } {
	return { r: r / 255, g: g / 255, b: b / 255, a };
}
