/**
 * A fake of the Figma REST endpoints Code Connect reads (getNodes,
 * components/component_sets by key and by file), built from the same
 * synthetic document as the fake Plugin API. Comparing the two providers on
 * identical data is how the tests check that REST and bridge produce the same
 * shapes.
 */

import type { CcFigmaApi } from "../../src/core/codeconnect/figma-context";
import type { FakeFigmaOptions, FakeNodeInit } from "./fake-figma";

interface Indexed {
	node: FakeNodeInit;
	parent: FakeNodeInit | null;
	page: string;
	y: number;
}

export interface FakeRestOptions {
	fileKey?: string;
	/** Published library lookups by component key → { file_key, node_id, setNodeId? }. */
	published?: Record<string, { file_key: string; node_id: string; setNodeId?: string }>;
	failWith?: number;
}

function httpError(status: number): Error {
	const e = new Error(`Figma API error (${status}): fake`);
	(e as Error & { status: number }).status = status;
	return e;
}

export function makeRest(doc: FakeFigmaOptions, opts: FakeRestOptions = {}) {
	const fileKey = opts.fileKey ?? (doc.fileKey === undefined ? "AbCdEfGhIjKlMnOpQrStUv" : (doc.fileKey ?? "AbCdEfGhIjKlMnOpQrStUv"));
	const index = new Map<string, Indexed>();
	const walk = (n: FakeNodeInit, parent: FakeNodeInit | null, page: string, y: number) => {
		index.set(n.id, { node: n, parent: n.orphan ? null : parent, page, y });
		for (const [i, c] of (n.children ?? []).entries()) walk(c, n, page, i);
	};
	for (const p of doc.pages) for (const [i, c] of p.children.entries()) walk(c, null, p.name, i);
	for (const n of doc.offPage ?? []) walk(n, null, "", 0);
	const calls: Array<{ method: string; args: unknown[] }> = [];

	const compMeta = (id: string) => {
		const e = index.get(id);
		if (!e) return undefined;
		return {
			key: e.node.key ?? "",
			name: e.node.name,
			description: e.node.description ?? "",
			remote: e.node.remote ?? false,
			...(e.parent?.type === "COMPONENT_SET" ? { componentSetId: e.parent.id } : {}),
		};
	};

	const toRest = (n: FakeNodeInit, depthLeft: number | undefined, components: Record<string, unknown>, sets: Record<string, unknown>): Record<string, unknown> => {
		const e = index.get(n.id);
		const out: Record<string, unknown> = { id: n.id, name: n.name, type: n.type, absoluteBoundingBox: { x: 0, y: (e?.y ?? 0) * 100 } };
		if (n.visible === false) out.visible = false;
		if (n.characters !== undefined) out.characters = n.characters;
		if (n.componentPropertyReferences) out.componentPropertyReferences = n.componentPropertyReferences;
		if (n.componentProperties) out.componentProperties = n.componentProperties;
		if (n.isExposedInstance) out.isExposedInstance = true;
		if (n.description) out.description = n.description;
		if ((n.type === "COMPONENT_SET" || (n.type === "COMPONENT" && e?.parent?.type !== "COMPONENT_SET")) && n.componentPropertyDefinitions && !n.defsThrow)
			out.componentPropertyDefinitions = n.componentPropertyDefinitions;
		if (n.type === "COMPONENT") components[n.id] = compMeta(n.id);
		if (n.type === "COMPONENT_SET") sets[n.id] = { key: n.key ?? "", name: n.name, description: n.description ?? "" };
		if (n.type === "INSTANCE" && n.mainId) {
			out.componentId = n.mainId;
			components[n.mainId] = compMeta(n.mainId);
			const main = index.get(n.mainId);
			if (main?.parent?.type === "COMPONENT_SET") sets[main.parent.id] = { key: main.parent.key ?? "", name: main.parent.name };
		}
		if (n.children && (depthLeft === undefined || depthLeft > 0)) {
			out.children = n.children.map((c) => toRest(c, depthLeft === undefined ? undefined : depthLeft - 1, components, sets));
		}
		return out;
	};

	const api: CcFigmaApi & { calls: typeof calls } = {
		calls,
		async getNodes(fk: string, ids: string[], options?: { depth?: number }) {
			calls.push({ method: "getNodes", args: [fk, ids, options] });
			if (opts.failWith) throw httpError(opts.failWith);
			if (fk !== fileKey) throw httpError(404);
			const nodes: Record<string, unknown> = {};
			for (const id of ids) {
				const e = index.get(id);
				if (!e || !e.page) {
					nodes[id] = null;
					continue;
				}
				const components: Record<string, unknown> = {};
				const sets: Record<string, unknown> = {};
				const document = toRest(e.node, options?.depth, components, sets);
				nodes[id] = { document, components, componentSets: sets };
			}
			return { name: doc.fileName ?? "Acme UI", nodes };
		},
		async getComponentByKey(key: string) {
			calls.push({ method: "getComponentByKey", args: [key] });
			if (opts.failWith) throw httpError(opts.failWith);
			const p = opts.published?.[key];
			if (!p) throw httpError(404);
			return { meta: { file_key: p.file_key, node_id: p.node_id, containing_frame: p.setNodeId ? { containingComponentSet: { nodeId: p.setNodeId } } : {} } };
		},
		async getComponentSetByKey(key: string) {
			calls.push({ method: "getComponentSetByKey", args: [key] });
			const p = opts.published?.[key];
			if (!p) throw httpError(404);
			return { meta: { file_key: p.file_key, node_id: p.node_id } };
		},
		async getComponents(fk: string) {
			calls.push({ method: "getComponents", args: [fk] });
			const components = [...index.values()]
				.filter((e) => e.node.type === "COMPONENT" && e.page)
				.map((e) => ({
					key: e.node.key ?? "",
					name: e.node.name,
					node_id: e.node.id,
					description: e.node.description ?? "",
					containing_frame: { pageName: e.page, ...(e.parent?.type === "COMPONENT_SET" ? { containingComponentSet: { nodeId: e.parent.id, name: e.parent.name } } : {}) },
				}));
			return { meta: { components } };
		},
		async getComponentSets(fk: string) {
			calls.push({ method: "getComponentSets", args: [fk] });
			const component_sets = [...index.values()]
				.filter((e) => e.node.type === "COMPONENT_SET")
				.map((e) => ({ key: e.node.key ?? "", name: e.node.name, node_id: e.node.id, description: e.node.description ?? "", containing_frame: { pageName: e.page } }));
			return { meta: { component_sets } };
		},
	};
	return api;
}
