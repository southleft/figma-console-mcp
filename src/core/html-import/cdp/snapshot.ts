/**
 * DOMSnapshot parsing (spec §4.4.9): Chrome's own paint order and the boxes and generated text of
 * pseudo-elements, mapped back to collector nodes through the `data-fh-i` attribute COLLECTOR set.
 *
 * Shapes measured against headless Chrome 158 (DOMSnapshot.captureSnapshot with
 * includePaintOrder, no computed styles):
 * - attributes are flat [nameIdx, valueIdx, …] string-table pairs per node;
 * - layout.bounds are document coordinates (scrolling doesn't change them);
 * - a pseudo-element is a node listed in nodes.pseudoType with no DOM children: its first layout
 *   object is the box, and further layout objects with the same nodeIndex carry its generated
 *   text fragments (a counter and its suffix are separate fragments); textBoxes give their lines;
 * - iframe documents are separate entries whose bounds are relative to the iframe's viewport.
 *
 * The raw snapshot can be large (every attribute string), so callers drop it right after this.
 */

import type { DomSnapshotSummary, Rect4, SnapshotPseudo } from "../types.js";

/** The subset of the DOMSnapshot.captureSnapshot reply this parser reads. */
export interface RawDomSnapshot {
	documents: Array<{
		nodes: {
			parentIndex?: number[];
			nodeType?: number[];
			backendNodeId?: number[];
			attributes?: number[][];
			pseudoType?: { index: number[]; value: number[] };
			contentDocumentIndex?: { index: number[]; value: number[] };
		};
		layout: {
			nodeIndex: number[];
			bounds: number[][];
			text?: number[];
			paintOrders?: number[];
		};
		textBoxes?: {
			layoutIndex: number[];
			bounds: number[][];
		};
	}>;
	strings: string[];
}

const FH_ATTRIBUTE = "data-fh-i";
const PSEUDO_KINDS = new Set(["before", "after", "marker"]);

function rect(b: number[] | undefined): Rect4 | null {
	if (!b || b.length < 4) return null;
	const [x, y, w, h] = b as [number, number, number, number];
	if (![x, y, w, h].every((v) => Number.isFinite(v))) return null;
	return [x, y, w, h];
}

function offsetRect(r: Rect4, dx: number, dy: number): Rect4 {
	return [r[0] + dx, r[1] + dy, r[2], r[3]];
}

/** Text boxes on the same row merged into one rect per line. */
function mergeLines(boxes: Rect4[]): Rect4[] {
	const sorted = [...boxes].sort((a, b) => a[1] - b[1] || a[0] - b[0]);
	const lines: Rect4[] = [];
	for (const b of sorted) {
		const last = lines[lines.length - 1];
		const mid = b[1] + b[3] / 2;
		if (last && mid >= last[1] && mid <= last[1] + last[3]) {
			const x = Math.min(last[0], b[0]);
			const y = Math.min(last[1], b[1]);
			const right = Math.max(last[0] + last[2], b[0] + b[2]);
			const bottom = Math.max(last[1] + last[3], b[1] + b[3]);
			lines[lines.length - 1] = [x, y, right - x, bottom - y];
		} else {
			lines.push([...b] as Rect4);
		}
	}
	return lines;
}

export function parseSnapshot(snap: RawDomSnapshot): DomSnapshotSummary {
	const strings = Array.isArray(snap?.strings) ? snap.strings : [];
	const docs = Array.isArray(snap?.documents) ? snap.documents : [];
	const str = (i: number | undefined): string | undefined =>
		i === undefined || i < 0 ? undefined : strings[i];
	const summary: DomSnapshotSummary = {
		paintOrder: new Map(),
		pseudo: [],
		backendNodeIds: new Map(),
		documents: docs.length,
	};

	// Document offsets: a child document's coordinates are relative to its iframe's viewport. The
	// iframe's border box origin is known; border + padding aren't (no computed styles requested),
	// so the difference between the iframe box and the child viewport is split evenly. hostBox lets
	// the normalizer place pseudo boxes exactly against the host's measured rect instead.
	const docOffset: Array<[number, number]> = docs.map(() => [0, 0]);
	const owners: Array<{ parentDoc: number; layoutBounds: Rect4 | null }> = [];
	docs.forEach((doc, d) => {
		const cdi = doc.nodes?.contentDocumentIndex;
		if (!cdi) return;
		const layoutOf = new Map<number, number>();
		doc.layout.nodeIndex.forEach((n, li) => {
			if (!layoutOf.has(n)) layoutOf.set(n, li);
		});
		cdi.index.forEach((nodeIdx, k) => {
			const child = cdi.value[k];
			if (child === undefined) return;
			const li = layoutOf.get(nodeIdx);
			owners[child] = {
				parentDoc: d,
				layoutBounds: li === undefined ? null : rect(doc.layout.bounds[li]),
			};
		});
	});
	// Parents come before children in Chrome's document list; resolve in order.
	for (let d = 0; d < docs.length; d++) {
		const owner = owners[d];
		if (!owner || !owner.layoutBounds) continue;
		const parent = docOffset[owner.parentDoc] ?? [0, 0];
		const viewport = rect(docs[d]?.layout.bounds[0]);
		const insetX = viewport
			? Math.max(0, (owner.layoutBounds[2] - viewport[2]) / 2)
			: 0;
		const insetY = viewport
			? Math.max(0, (owner.layoutBounds[3] - viewport[3]) / 2)
			: 0;
		docOffset[d] = [
			parent[0] + owner.layoutBounds[0] + insetX,
			parent[1] + owner.layoutBounds[1] + insetY,
		];
	}

	docs.forEach((doc, d) => {
		const nodes = doc.nodes ?? {};
		const layout = doc.layout;
		if (!layout || !Array.isArray(layout.nodeIndex)) return;
		const [dx, dy] = docOffset[d] ?? [0, 0];

		// node → raw index from the data-fh-i attribute.
		const rawOf = new Map<number, number>();
		const attrs = nodes.attributes ?? [];
		for (let n = 0; n < attrs.length; n++) {
			const pairs = attrs[n];
			if (!pairs || pairs.length < 2) continue;
			for (let k = 0; k + 1 < pairs.length; k += 2) {
				if (str(pairs[k]) !== FH_ATTRIBUTE) continue;
				const raw = Number.parseInt(str(pairs[k + 1]) ?? "", 10);
				if (Number.isInteger(raw) && raw >= 0) rawOf.set(n, raw);
				break;
			}
		}

		// node → every layout index it owns (a pseudo's box first, then its text fragments).
		const layoutsOf = new Map<number, number[]>();
		layout.nodeIndex.forEach((n, li) => {
			const list = layoutsOf.get(n);
			if (list) list.push(li);
			else layoutsOf.set(n, [li]);
		});

		const paintOrders = layout.paintOrders;
		const backend = nodes.backendNodeId ?? [];
		for (const [n, raw] of rawOf) {
			const b = backend[n];
			if (typeof b === "number") summary.backendNodeIds.set(raw, b);
			const lis = layoutsOf.get(n);
			if (!lis || !paintOrders) continue;
			const po = paintOrders[lis[0] as number];
			if (typeof po === "number") summary.paintOrder.set(raw, po);
		}

		const pt = nodes.pseudoType;
		if (!pt) return;
		const parentIndex = nodes.parentIndex ?? [];
		const boxesByLayout = new Map<number, Rect4[]>();
		const tb = doc.textBoxes;
		if (tb) {
			tb.layoutIndex.forEach((li, k) => {
				const r = rect(tb.bounds[k]);
				if (!r) return;
				const list = boxesByLayout.get(li);
				if (list) list.push(r);
				else boxesByLayout.set(li, [r]);
			});
		}
		pt.index.forEach((n, k) => {
			const kind = str(pt.value[k]);
			if (!kind || !PSEUDO_KINDS.has(kind)) return;
			const hostNode = parentIndex[n];
			if (hostNode === undefined) return;
			const host = rawOf.get(hostNode);
			if (host === undefined) return;
			const lis = layoutsOf.get(n);
			if (!lis || lis.length === 0) return;
			const box = rect(layout.bounds[lis[0] as number]);
			if (!box) return;
			let text = "";
			const lineBoxes: Rect4[] = [];
			for (const li of lis) {
				const t = layout.text?.[li];
				if (t === undefined || t < 0) continue;
				text += str(t) ?? "";
				for (const r of boxesByLayout.get(li) ?? []) lineBoxes.push(r);
			}
			const entry: SnapshotPseudo = {
				host,
				kind: kind as SnapshotPseudo["kind"],
				box: offsetRect(box, dx, dy),
				doc: d,
			};
			if (text) entry.text = text;
			if (lineBoxes.length)
				entry.lines = mergeLines(lineBoxes).map((r) => offsetRect(r, dx, dy));
			const hostLis = layoutsOf.get(hostNode);
			const hostBox = hostLis
				? rect(layout.bounds[hostLis[0] as number])
				: null;
			if (hostBox) entry.hostBox = offsetRect(hostBox, dx, dy);
			summary.pseudo.push(entry);
		});
	});
	return summary;
}

/** Spec §4.4.9 gating: Local always; Cloud only under both caps, and never on unknown sizes. */
export function snapshotAllowed(
	limits: { snapshotMaxElements: number; snapshotMaxHtmlChars: number },
	o: { elementsVisited?: number; htmlChars?: number } | undefined,
): boolean {
	const elementsCap = limits.snapshotMaxElements;
	const htmlCap = limits.snapshotMaxHtmlChars;
	if (
		elementsCap === Number.POSITIVE_INFINITY &&
		htmlCap === Number.POSITIVE_INFINITY
	)
		return true;
	const elements = o?.elementsVisited;
	const html = o?.htmlChars;
	if (elements === undefined || html === undefined || html < 0) return false;
	return elements <= elementsCap && html <= htmlCap;
}
