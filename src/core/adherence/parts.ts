/**
 * Part-level gaps: the system HAS the component, but not a part the request
 * needs (an article-preview card with no image area, a table with no
 * pagination). Checked against what the component actually contains — its
 * properties, variant axes/values, slots, layer names and nested instances —
 * so a missing part is reported instead of being hand-added on top.
 */
import { type CatalogEntry, tokenize, tokenizeDetailed } from "./matching.js";

/** What the plugin reads from a component (all variants, unioned). */
export interface ComponentAnatomy {
	/** Layer names and nested-instance component names, with the variant they occur in. `text` marks a text layer. */
	layers: Array<{ name: string; variant?: string; text?: boolean }>;
	/** A variant that shows an image fill (or "" for a plain component). */
	imageIn?: string;
	textLayers: number;
	/** The read stopped before the end (a very large component): a part it didn't find may still be there. */
	truncated?: boolean;
}

/**
 * Parts any text layer can carry (content is set through properties/overrides).
 * A word for text is not a word for a component, even where the synonym table
 * pairs them: "label" is text, its synonyms badge, tag and chip are not.
 */
const TEXT_PARTS = new Set(
	[
		"heading", "title", "subtitle", "subheading", "text", "description", "excerpt", "summary", "body", "caption",
		"label", "meta", "metadata", "date", "time", "timestamp", "author", "byline", "price", "value", "name", "copy",
		"content", "headline", "number", "amount", "percentage", "change", "count", "email", "phone", "username", "role",
	].map((w) => tokenizeDetailed(w)[0]?.raw ?? w),
);

export interface PartCheck {
	part: string;
	status: "present" | "missing" | "unverified";
	/** Where it was found: a property, variant value, or layer (and variant). */
	foundIn?: string;
	/**
	 * The part is a component of its own in the system ("links" → Link): build it
	 * with that, in a slot or beside the instance. Key and nodeId are the ones to
	 * instantiate (a set's default variant).
	 */
	separateComponent?: { name: string; key: string; nodeId?: string };
}

export function checkParts(parts: string[], entry: Pick<CatalogEntry, "properties" | "variantAxes" | "description">, anatomy?: ComponentAnatomy): PartCheck[] {
	const props = entry.properties ?? [];
	const axes = entry.variantAxes ?? [];
	// Places made to hold other content: a slot property, or anything named "slot"
	// (some libraries build slots as frames shown by a BOOLEAN property, or as a swap
	// called "Slot"). A swap property as such is not one: most hold an icon, and
	// offering a Badge's "Icon" swap for an avatar would hide a real gap.
	const namedSlot = (name: string) => tokenize(name).includes("slot");
	const slotProps = props.filter((p) => p.type === "SLOT" || namedSlot(p.name));
	const slotLayers = (anatomy?.layers ?? []).filter((l) => !l.text && namedSlot(l.name));
	const open = slotProps.length
		? slotProps.slice(0, 3).map((p) => `${p.type === "INSTANCE_SWAP" ? "swap" : "slot"} "${p.name}"`)
		: slotLayers.slice(0, 3).map((l) => `slot layer "${l.name}"`);
	return parts.map((part) => {
		const wantTokens = tokenizeDetailed(part);
		const want = wantTokens.map((t) => t.canon);
		if (want.length === 0) return { part, status: "unverified" as const };
		// A name answers to a part when they share a word, or a synonym of the same kind:
		// "tag" finds "Badge" and "title" finds "Heading", but "badge" does not find a
		// property, frame or text called "label". That is the label's text, not a badge.
		const hit = (text: string) => {
			const have = tokenizeDetailed(text);
			return wantTokens.some((w) => have.some((h) => h.raw === w.raw || (h.canon === w.canon && TEXT_PARTS.has(h.raw) === TEXT_PARTS.has(w.raw))));
		};
		const isText = wantTokens.every((t) => TEXT_PARTS.has(t.raw));
		for (const p of props) if (hit(p.name)) return { part, status: "present" as const, foundIn: `property "${p.name}" (${p.type})` };
		for (const a of axes) {
			if (hit(a.name)) return { part, status: "present" as const, foundIn: `variant axis "${a.name}"` };
			const v = a.values.find(hit);
			if (v) return { part, status: "present" as const, foundIn: `variant ${a.name}=${v}` };
		}
		if (anatomy) {
			const l = anatomy.layers.find((x) => hit(x.name));
			if (l) return { part, status: "present" as const, foundIn: `layer "${l.name}"${l.variant ? ` in variant ${l.variant}` : ""}` };
			if (want.includes("image") && anatomy.imageIn !== undefined)
				return { part, status: "present" as const, foundIn: `image fill${anatomy.imageIn ? ` in variant ${anatomy.imageIn}` : ""}` };
			if (isText && (anatomy.textLayers > 0 || props.some((p) => p.type === "TEXT")))
				return { part, status: "present" as const, foundIn: "text layer (set its content)" };
		} else if (isText && props.some((p) => p.type === "TEXT")) {
			return { part, status: "present" as const, foundIn: "text property" };
		}
		// Nothing is named for it. A slot may still hold it; and without the component's
		// layers (library components, a failed or cut-off read) it may be a fixed layer.
		// Only a component read in full, with nowhere to put it, lacks it.
		if (open.length) return { part, status: "unverified" as const, foundIn: `may fit ${open.join(" or ")}` };
		if (!anatomy) return { part, status: "unverified" as const };
		if (anatomy.truncated) return { part, status: "unverified" as const, foundIn: "the component is too large to read in full" };
		return { part, status: "missing" as const };
	});
}

/**
 * Plugin code that reads anatomy for the given component / component-set node ids.
 * Every variant is read, up to 9,600 layers per component (400 per variant) and
 * 600 distinct names; a read that stops short says so with `truncated`.
 */
export function anatomyCode(nodeIds: string[]): string {
	return `const ids = ${JSON.stringify(nodeIds.slice(0, 40))};
const out = {};
for (const id of ids) {
  const n = await figma.getNodeByIdAsync(id);
  if (!n) continue;
  const variants = n.type === "COMPONENT_SET" ? n.children : [n];
  const layers = []; let imageIn; let textLayers = 0; const seen = new Set();
  let budget = 9600; let truncated = false;
  for (const v of variants) {
    if (budget <= 0) { truncated = true; break; }
    const vname = n.type === "COMPONENT_SET" ? v.name : undefined;
    const stack = [...(v.children || [])]; let count = 0;
    while (stack.length && count < 400 && budget > 0) {
      const c = stack.shift(); count++; budget--;
      const isText = c.type === "TEXT";
      if (isText) textLayers++;
      try {
        if (imageIn === undefined && Array.isArray(c.fills) && c.fills.some(f => f.type === "IMAGE" && f.visible !== false)) imageIn = vname || "";
      } catch (e) {}
      const names = [c.name];
      if (c.type === "INSTANCE") { try { const mc = await c.getMainComponentAsync(); if (mc) names.push(mc.parent && mc.parent.type === "COMPONENT_SET" ? mc.parent.name : mc.name); } catch (e) {} }
      for (const nm of names) {
        const k = (isText ? "T:" : "L:") + nm;
        if (seen.has(k)) continue;
        seen.add(k);
        layers.push(isText ? { name: nm, variant: vname, text: true } : { name: nm, variant: vname });
      }
      if (c.type !== "INSTANCE" && "children" in c) stack.push(...c.children);
    }
    if (stack.length) truncated = true;
  }
  if (layers.length > 600) truncated = true;
  out[id] = { layers: layers.slice(0, 600), imageIn, textLayers };
  if (truncated) out[id].truncated = true;
}
return out;`;
}
