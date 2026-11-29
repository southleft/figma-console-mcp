/**
 * JSON graph input → DiagramModel (spec §10). Zod has already checked shapes
 * and per-field caps; this adds graph integrity (GRAPH_INVALID), name
 * resolution for shapes and colors (INVALID_INPUT), link schemes, and the
 * mode's graph caps through GraphBuilder (Cloud caps apply even though the
 * schema allows the Local maximums).
 */

import { DiagramError, WarningSink } from "./errors.js";
import { sourceHash } from "./ids.js";
import { LOCAL_LIMITS, type DiagramLimits } from "./limits.js";
import type { Cap, DGroup, DiagramModel, DNode, Direction, LineKind, RichText, StyleSpec } from "./model.js";
import { GraphBuilder } from "./mermaid/graph-builder.js";
import { decodeLabel, isAllowedLink } from "./rich-text.js";
import type { GraphInput } from "./schemas.js";
import { canonicalShapeNames, resolveJsonShape, type NodeShape } from "./shapes.js";
import { figjamColorNames, resolveJsonColor, type ColorRole } from "./style.js";

export interface JsonGraphOptions {
	arrowhead?: "open" | "filled";
}

function normDirection(d: string | undefined): Direction | undefined {
	if (d === undefined) return undefined;
	return d === "TD" ? "TB" : (d as Direction);
}

function graphInvalid(message: string, details?: unknown): DiagramError {
	return new DiagramError({ code: "GRAPH_INVALID", message, details });
}

/** Collects bad color/shape names so one error lists them all. */
class NameProblems {
	readonly colors: Array<{ where: string; value: string; role: ColorRole }> = [];
	readonly shapes: Array<{ where: string; value: string }> = [];
	readonly links: Array<{ where: string; value: string }> = [];

	throwIfAny(): void {
		if (this.colors.length) {
			const roles = [...new Set(this.colors.map((c) => c.role))];
			const names = roles.map((r) => `${r}: ${figjamColorNames(r).join(", ")}`).join("; ");
			throw new DiagramError({
				code: "INVALID_INPUT",
				message: `Unknown color${this.colors.length > 1 ? "s" : ""}: ${this.colors
					.slice(0, 10)
					.map((c) => `${c.where} "${c.value}"`)
					.join(", ")}. Use a FigJam color (${names}), any CSS color name, or hex.`,
				hint: "Use a FigJam color (lightBlue, yellow, violet, …), a CSS color name, or hex.",
				details: { colors: this.colors.slice(0, 50) },
			});
		}
		if (this.shapes.length) {
			throw new DiagramError({
				code: "INVALID_INPUT",
				message: `Unknown shape${this.shapes.length > 1 ? "s" : ""}: ${this.shapes
					.slice(0, 10)
					.map((s) => `${s.where} "${s.value}"`)
					.join(", ")}. Use one of: ${canonicalShapeNames(true).join(", ")}.`,
				details: { shapes: this.shapes.slice(0, 50) },
			});
		}
		if (this.links.length) {
			throw new DiagramError({
				code: "INVALID_INPUT",
				message: `Links must start with https://, http:// or mailto:. Rejected: ${this.links
					.slice(0, 10)
					.map((l) => l.where)
					.join(", ")}.`,
				details: { links: this.links.slice(0, 50) },
			});
		}
	}
}

export function graphFromJson(input: GraphInput, limits: DiagramLimits = LOCAL_LIMITS, opts: JsonGraphOptions = {}): DiagramModel {
	const warnings = new WarningSink();
	const markdown = input.markdown === true;
	const arrowCap: Cap = opts.arrowhead === "filled" ? "ARROW_EQUILATERAL" : "ARROW_LINES";
	const problems = new NameProblems();
	const b = new GraphBuilder("graph", limits);

	const label = (raw: string | undefined, fallback: string, max: number, what: string): RichText => {
		if (raw === undefined) return { text: fallback };
		const r = decodeLabel(raw, { source: "json", markdown, maxLength: max, what, example: fallback, warnings, limits });
		return r.text ? r : { text: fallback };
	};
	const color = (value: string | undefined, role: ColorRole, where: string) => {
		if (value === undefined) return undefined;
		const c = resolveJsonColor(value, role);
		if (!c) problems.colors.push({ where, value, role });
		return c ?? undefined;
	};

	// Groups: integrity first (all Map-based), then add in input order.
	const groupInputs = new Map<string, NonNullable<GraphInput["groups"]>[number]>();
	for (const g of input.groups ?? []) {
		if (groupInputs.has(g.id)) throw graphInvalid(`Group id "${g.id}" is used twice.`, { id: g.id });
		groupInputs.set(g.id, g);
	}
	const nodeIds = new Set<string>();
	for (const n of input.nodes) {
		if (nodeIds.has(n.id)) throw graphInvalid(`Node id "${n.id}" is used twice.`, { id: n.id });
		if (groupInputs.has(n.id)) throw graphInvalid(`"${n.id}" is both a node id and a group id.`, { id: n.id });
		nodeIds.add(n.id);
	}
	const depthOf = new Map<string, number>();
	for (const g of groupInputs.values()) {
		if (g.parent !== undefined && !groupInputs.has(g.parent)) {
			throw graphInvalid(`Group "${g.id}" has unknown parent "${g.parent}".`, { id: g.id, parent: g.parent });
		}
	}
	for (const g of groupInputs.values()) {
		// Walk up with a visited set: a repeat means a cycle, whatever its length.
		const seen = new Set<string>([g.id]);
		const path = [g.id];
		let p = g.parent;
		while (p !== undefined) {
			if (seen.has(p)) {
				throw graphInvalid(`Groups form a cycle: ${[...path, p].join(" → ")}.`, { cycle: [...path, p] });
			}
			seen.add(p);
			path.push(p);
			p = groupInputs.get(p)?.parent;
		}
		depthOf.set(g.id, path.length);
		if (path.length > limits.MAX_GROUP_DEPTH) {
			throw new DiagramError({
				code: "GRAPH_INVALID",
				message: `Group "${g.id}" is nested ${path.length} deep; the limit is ${limits.MAX_GROUP_DEPTH}.`,
				details: { limit: "groupDepth", value: path.length, max: limits.MAX_GROUP_DEPTH },
			});
		}
	}

	for (const g of input.groups ?? []) {
		const style: StyleSpec = {};
		const fill = color(g.color, "section", `group "${g.id}" color`);
		if (fill) style.fill = fill;
		const group: DGroup = {
			id: g.id,
			label: label(g.label, g.id, limits.MAX_GROUP_LABEL, "group label"),
			style,
			role: "subgraph",
			line: 0,
		};
		if (g.parent !== undefined) group.parent = g.parent;
		const dir = normDirection(g.direction);
		if (dir) group.direction = dir;
		b.addGroup(group, depthOf.get(g.id) ?? 1);
	}

	for (const n of input.nodes) {
		if (n.group !== undefined && !groupInputs.has(n.group)) {
			throw graphInvalid(`Node "${n.id}" is in unknown group "${n.group}".`, { id: n.id, group: n.group });
		}
		const kind = n.kind ?? "shape";
		let shape: NodeShape = "rounded";
		if (kind === "text") shape = "text";
		else if (n.shape !== undefined) {
			const resolved = resolveJsonShape(n.shape);
			if (!resolved) problems.shapes.push({ where: `node "${n.id}"`, value: n.shape });
			else shape = resolved;
		}
		const style: StyleSpec = {};
		const fill = color(n.color, kind === "sticky" ? "sticky" : "shape", `node "${n.id}" color`);
		if (fill) style.fill = fill;
		const textColor = color(n.textColor, "text", `node "${n.id}" textColor`);
		if (textColor) style.textColor = textColor;
		const lbl = label(n.label, n.id, limits.MAX_NODE_LABEL, "node label");
		if (n.link !== undefined) {
			if (isAllowedLink(n.link)) lbl.link = n.link.trim();
			else problems.links.push({ where: `node "${n.id}"`, value: n.link });
		}
		const node: DNode = {
			id: n.id,
			label: lbl,
			shape,
			role: kind === "sticky" ? "sticky" : kind === "text" ? "text" : "node",
			style,
			classes: [],
			line: 0,
		};
		if (n.group !== undefined) node.group = n.group;
		b.addNode(node);
	}

	const edges = input.edges ?? [];
	for (let i = 0; i < edges.length; i++) {
		const e = edges[i];
		for (const end of [e.from, e.to]) {
			if (!nodeIds.has(end) && !groupInputs.has(end)) {
				throw graphInvalid(`Edge ${i} (${e.from} → ${e.to}) refers to "${end}", which isn't a node or group id.`, {
					edge: i,
					id: end,
				});
			}
		}
	}
	for (let i = 0; i < edges.length; i++) {
		const e = edges[i];
		const arrow = e.arrow ?? "end";
		const style: StyleSpec = {};
		const stroke = color(e.color, "connector", `edge ${i} color`);
		if (stroke) style.stroke = stroke;
		const line: LineKind = e.line ?? "solid";
		const edge = {
			from: e.from,
			to: e.to,
			line,
			startCap: e.startCap ?? (arrow === "start" || arrow === "both" ? arrowCap : "NONE"),
			endCap: e.endCap ?? (arrow === "end" || arrow === "both" ? arrowCap : "NONE"),
			minLength: e.minLength ?? 1,
			style,
			sourceLine: 0,
		} as Parameters<GraphBuilder["addEdge"]>[0];
		if (e.lineType) edge.lineType = e.lineType;
		if (e.label !== undefined) {
			const l = label(e.label, "", limits.MAX_EDGE_LABEL, "edge label");
			if (l.text) edge.label = l;
		}
		b.addEdge(edge);
	}

	problems.throwIfAny();

	const direction = normDirection(input.direction) ?? "TB";
	const graph = b.build(direction, input.direction !== undefined);
	const text = JSON.stringify(input);
	return {
		kind: "graph",
		graph,
		warnings: warnings.toArray(),
		source: { format: "json", hash: sourceHash(text), text },
	};
}
