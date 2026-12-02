/**
 * A small in-memory Figma document for running plugin-side scripts in jest.
 *
 * It models the part of the Plugin API those scripts rely on: node trees with
 * parent links and findOne/findAll, components, and instances whose sublayer
 * ids follow Figma's rule — "I" + the instance's id path + the id of the layer
 * in the component ("I100:1;40:2;30:4"). Swapping a nested instance rebuilds
 * its sublayers from the new component, as Figma does, so their ids change.
 */

export type N = any;

const CONTAINERS = new Set(["PAGE", "SECTION", "FRAME", "GROUP", "COMPONENT", "COMPONENT_SET", "INSTANCE"]);
const NOT_COPIED = new Set(["id", "parent", "children", "findAll", "findOne", "findAllWithCriteria", "overrides"]);

export const idSegs = (id: string): string[] => String(id).replace(/^I/, "").split(";");

let auto = 0;
export function mk(type: string, name: string, props: Record<string, any> = {}, children?: N[]): N {
	const n: N = { id: props.id ?? `9${++auto}:1`, name, type, visible: true, ...props };
	if (CONTAINERS.has(type) || children) {
		n.children = children ?? [];
		for (const c of n.children) c.parent = n;
		n.findAll = (fn: (x: N) => boolean = () => true) => descendants(n).filter(fn);
		n.findOne = (fn: (x: N) => boolean) => descendants(n).find(fn) ?? null;
		n.findAllWithCriteria = (criteria: { types: string[] }) => descendants(n).filter((x) => criteria.types.includes(x.type));
	}
	return n;
}

export function descendants(n: N): N[] {
	const out: N[] = [];
	const walk = (x: N) => {
		for (const c of x.children ?? []) {
			out.push(c);
			walk(c);
		}
	};
	walk(n);
	return out;
}

export function find(root: N, id: string): N | null {
	return root.id === id ? root : (descendants(root).find((x) => x.id === id) ?? null);
}

export function byName(root: N, name: string): N {
	const hit = descendants(root).find((x) => x.name === name);
	if (!hit) throw new Error(`No layer named "${name}" under ${root.name}`);
	return hit;
}

function copyOf(def: N, ownerId: string): N {
	const props: Record<string, any> = {};
	for (const k of Object.keys(def)) if (!NOT_COPIED.has(k)) props[k] = def[k];
	props.id = `I${[...idSegs(ownerId), ...idSegs(def.id)].join(";")}`;
	const copy = mk(def.type, def.name, props, def.children ? def.children.map((c: N) => copyOf(c, ownerId)) : undefined);
	if (def.type === "INSTANCE") copy.overrides = [];
	return copy;
}

/** Root-level styling an instance takes from its component. */
const ROOT_STYLE = [
	"fills", "strokes", "effects", "strokeWeight", "fillStyleId", "strokeStyleId", "effectStyleId", "boundVariables",
	"cornerRadius", "topLeftRadius", "topRightRadius", "bottomLeftRadius", "bottomRightRadius",
	"layoutMode", "layoutWrap", "paddingLeft", "paddingRight", "paddingTop", "paddingBottom", "itemSpacing", "counterAxisSpacing",
];

/** An instance of `component` with the given id (a placed instance, or a nested one inside a component). */
export function instantiate(component: N, id: string, name?: string): N {
	const set = component.parent && component.parent.type === "COMPONENT_SET" ? component.parent : null;
	const props: Record<string, any> = { id };
	for (const k of ROOT_STYLE) if (k in component) props[k] = component[k];
	const inst = mk("INSTANCE", name ?? (set ? set.name : component.name), props, (component.children ?? []).map((c: N) => copyOf(c, id)));
	inst.getMainComponentAsync = async () => component;
	inst.overrides = [];
	return inst;
}

/** Point an instance at another component: its sublayers are rebuilt from it (new ids), root styling follows. */
export function swap(inst: N, component: N): void {
	for (const k of ROOT_STYLE) {
		if (k in component) inst[k] = component[k];
		else delete inst[k];
	}
	inst.children = (component.children ?? []).map((c: N) => copyOf(c, inst.id));
	for (const c of inst.children) c.parent = inst;
	inst.getMainComponentAsync = async () => component;
}

const rgb = (hex: string) => {
	const n = parseInt(hex.slice(1), 16);
	return { r: ((n >> 16) & 255) / 255, g: ((n >> 8) & 255) / 255, b: (n & 255) / 255 };
};
/** A solid paint bound to a variable (the hex is what it resolves to in the current mode). */
export const bound = (variableId: string, hex = "#000000", opacity?: number) => ({
	type: "SOLID",
	visible: true,
	color: rgb(hex),
	...(opacity === undefined ? {} : { opacity }),
	boundVariables: { color: { type: "VARIABLE_ALIAS", id: variableId } },
});
/** A solid paint with a raw colour. */
export const raw = (hex: string, opacity?: number) => ({ type: "SOLID", visible: true, color: rgb(hex), ...(opacity === undefined ? {} : { opacity }) });
export const alias = (id: string) => ({ type: "VARIABLE_ALIAS", id });

export interface FakeFigmaOptions {
	/** Every tree a script may reach by id: the screen, component pages… */
	roots: N[];
	variables?: Record<string, string>;
	styles?: Record<string, string>;
	selection?: N[];
}

/** The `figma` global for a script: lookups by id over the given trees. */
export function fakeFigma(opts: FakeFigmaOptions): N {
	const lookup = (id: string) => {
		for (const r of opts.roots) {
			const hit = find(r, id);
			if (hit) return hit;
		}
		return null;
	};
	return {
		mixed: Symbol("mixed"),
		fileKey: "TESTFILE",
		root: { name: "Test file", children: opts.roots.filter((r) => r.type === "PAGE") },
		currentPage: { selection: opts.selection ?? [] },
		getNodeByIdAsync: async (id: string) => lookup(id),
		getStyleByIdAsync: async (id: string) => (opts.styles && opts.styles[id] ? { id, name: opts.styles[id] } : null),
		variables: {
			getVariableByIdAsync: async (id: string) => (opts.variables && opts.variables[id] ? { id, name: opts.variables[id] } : null),
		},
	};
}

const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;
/** Run a plugin script (the body executeCodeViaUI would run) against a fake `figma`. */
export async function runPluginScript(code: string, figma: N): Promise<any> {
	return await new AsyncFunction("figma", code)(figma);
}
