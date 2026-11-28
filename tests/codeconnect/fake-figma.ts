/**
 * A small fake of the Figma Plugin API, enough to run the Code Connect plugin
 * scripts (CONTEXT / MAP / INVENTORY / KEY_LOOKUP) in Jest. Scripts run the
 * way the Desktop Bridge runs them: wrapped in an async IIFE. Using
 * `new Function` here is test-only; production code never evaluates scripts.
 */

export interface FakeNodeInit {
	id: string;
	type: string;
	name: string;
	key?: string;
	remote?: boolean;
	description?: string;
	visible?: boolean;
	characters?: string;
	children?: FakeNodeInit[];
	componentPropertyDefinitions?: Record<string, unknown>;
	componentPropertyReferences?: Record<string, string>;
	componentProperties?: Record<string, { type: string; value: string | boolean }>;
	variantProperties?: Record<string, string>;
	isExposedInstance?: boolean;
	/** INSTANCE: id of the main component (looked up in the registry). */
	mainId?: string;
	/** COMPONENT_SET: id of the default variant (else the first child). */
	defaultVariantId?: string;
	publishStatus?: "UNPUBLISHED" | "CURRENT" | "CHANGED" | "hang";
	/** Make componentPropertyDefinitions throw, like a remote variant whose set isn't loaded. */
	defsThrow?: boolean;
	/** Detach from its parent (a remote main without a parent). */
	orphan?: boolean;
}

export class FakeNode {
	parent: FakeNode | null = null;
	children: FakeNode[] = [];
	readonly id: string;
	readonly type: string;
	readonly name: string;
	readonly key: string;
	readonly remote: boolean;
	readonly description: string;
	readonly visible: boolean;
	readonly characters?: string;
	readonly componentPropertyReferences?: Record<string, string>;
	readonly componentProperties?: Record<string, { type: string; value: string | boolean }>;
	readonly variantProperties?: Record<string, string>;
	readonly isExposedInstance?: boolean;
	constructor(
		readonly init: FakeNodeInit,
		private readonly registry: Map<string, FakeNode>,
	) {
		this.id = init.id;
		this.type = init.type;
		this.name = init.name;
		this.key = init.key ?? "";
		this.remote = init.remote ?? false;
		this.description = init.description ?? "";
		this.visible = init.visible ?? true;
		if (init.characters !== undefined) this.characters = init.characters;
		if (init.componentPropertyReferences) this.componentPropertyReferences = init.componentPropertyReferences;
		if (init.componentProperties) this.componentProperties = init.componentProperties;
		if (init.variantProperties) this.variantProperties = init.variantProperties;
		if (init.isExposedInstance !== undefined) this.isExposedInstance = init.isExposedInstance;
	}
	get componentPropertyDefinitions(): Record<string, unknown> {
		if (this.init.defsThrow) throw new Error("in get_componentPropertyDefinitions: Component set has been deleted");
		if (this.type === "COMPONENT" && this.parent?.type === "COMPONENT_SET")
			throw new Error("Can only get definitions of a component set or non-variant component");
		return this.init.componentPropertyDefinitions ?? {};
	}
	get defaultVariant(): FakeNode | undefined {
		if (this.type !== "COMPONENT_SET") return undefined;
		return (this.init.defaultVariantId && this.registry.get(this.init.defaultVariantId)) || this.children[0];
	}
	async getMainComponentAsync(): Promise<FakeNode | null> {
		return this.init.mainId ? (this.registry.get(this.init.mainId) ?? null) : null;
	}
	getPublishStatusAsync(): Promise<string> {
		if (this.init.publishStatus === "hang") return new Promise(() => undefined);
		return Promise.resolve(this.init.publishStatus ?? "CURRENT");
	}
}

export interface FakeFigmaOptions {
	pages: Array<{ name: string; children: FakeNodeInit[] }>;
	/** Library/other nodes reachable by id (e.g. remote mains) but not on a page. */
	offPage?: FakeNodeInit[];
	fileKey?: string | null;
	fileName?: string;
	editorType?: string;
	selection?: string[];
}

export function makeFigma(opts: FakeFigmaOptions) {
	const registry = new Map<string, FakeNode>();
	const build = (init: FakeNodeInit, parent: FakeNode | null): FakeNode => {
		const node = new FakeNode(init, registry);
		registry.set(init.id, node);
		node.parent = init.orphan ? null : parent;
		node.children = (init.children ?? []).map((c) => build(c, node));
		return node;
	};
	const pages = opts.pages.map((p, i) => {
		const page = new FakeNode({ id: `0:${i + 1}`, type: "PAGE", name: p.name }, registry);
		page.children = p.children.map((c) => build(c, page));
		return page;
	});
	for (const n of opts.offPage ?? []) build(n, null);
	const root = { name: opts.fileName ?? "Acme UI", children: pages };
	const all = (types: string[]) => {
		const out: FakeNode[] = [];
		const stack = [...pages];
		while (stack.length) {
			const n = stack.shift() as FakeNode;
			if (types.includes(n.type)) out.push(n);
			stack.push(...n.children);
		}
		return out;
	};
	const figma = {
		editorType: opts.editorType ?? "figma",
		fileKey: opts.fileKey === undefined ? "AbCdEfGhIjKlMnOpQrStUv" : opts.fileKey,
		root: { ...root, findAllWithCriteria: ({ types }: { types: string[] }) => all(types) },
		currentPage: { selection: (opts.selection ?? []).map((id) => registry.get(id)).filter((n): n is FakeNode => !!n) },
		getNodeByIdAsync: async (id: string) => registry.get(id) ?? null,
		loadAllPagesAsync: async () => undefined,
	};
	return { figma, registry };
}

/**
 * Figma's sandbox rule, found live (2026-11-28): Design files refuse a whole
 * script whose text contains "import" followed by "(", even inside a string.
 * The error text matches Realms-shim's import check, \bimport\s*(\(|\/\/|\/\*),
 * so "import" before "//" or "/*" is refused here too (stricter than that: no
 * \b, any case). Only the "(" form is verified live.
 */
export const IMPORT_CALL = /import\s*(?:\(|\/\/|\/\*)/i;

/** Realms-shim's HTML-comment check (not verified live; refused here to be safe). */
export const HTML_COMMENT = /<!--|-->/;

/**
 * Run a plugin script the way the bridge does: inside an async IIFE, refusing
 * it first the way a Design file's sandbox would.
 */
export async function runScript(code: string, figma: unknown): Promise<unknown> {
	if (IMPORT_CALL.test(code)) throw new SyntaxError("Syntax error: possible import expression rejected");
	if (HTML_COMMENT.test(code)) throw new SyntaxError("Syntax error: possible html comment syntax rejected");
	const fn = new Function("figma", `return (async function() {\n${code}\n})()`);
	return fn(figma);
}

/** A connector whose executeCodeViaUI runs scripts against a fake figma, with the bridge envelope. */
export function fakeConnector(figma: unknown, opts: { fail?: string } = {}) {
	const calls: Array<{ code: string; timeoutMs?: number; fileKey?: string }> = [];
	return {
		calls,
		async executeCodeViaUI(code: string, timeoutMs?: number, fileKey?: string) {
			calls.push({ code, timeoutMs, fileKey });
			if (opts.fail) return { success: false, error: opts.fail };
			try {
				return { success: true, result: await runScript(code, figma) };
			} catch (e) {
				return { success: false, error: e instanceof Error ? e.message : String(e) };
			}
		},
	};
}
