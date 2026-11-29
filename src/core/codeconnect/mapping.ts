/**
 * Figma component × code component → mapping plan (spec §4.11).
 *
 * Deterministic and explainable: every binding records the rule that made it,
 * and a binding may only target a prop the code component declares (or a
 * native-element prop it inherits). When nothing fits, the property is listed
 * as unmatched with a reason instead of being forced onto something.
 */

import type { ComponentDecisions } from "../adherence/props-parity.js";
import {
	BOOLEAN_VALUES,
	baseState,
	DATA_AXIS,
	INTERACTION_STATES,
	isNumericValue,
	isTruthyBooleanValue,
	norm,
	normValue,
	OFF_VALUES,
	RESPONSIVE_AXIS,
	RUNTIME_PROPS,
	RUNTIME_STATES,
	STATE_AXIS,
	stripFlag,
} from "./parity-helpers.js";
import type {
	CodeModel,
	CodePropModel,
	FigmaComponentContext,
	FigmaDescendant,
	FigmaProp,
	FigmaPropType,
} from "./types.js";

export interface PropOverride {
	figmaProperty: string;
	codeProp?: string;
	omit?: boolean;
	values?: Array<{ figma: string; code?: string | number | boolean; omit?: boolean }>;
}

export interface MappingOptions {
	omitDefaultValues: boolean;
	nestedInstances: "exposed" | "connected" | "none";
	/** Does this nested main component have a doc with the same label? */
	connectedNested?: (main: { key: string; setKey?: string; id: string }) => { templateId?: string } | null;
	overrides: PropOverride[];
	decisions?: ComponentDecisions;
}

export type CodeValue = string | number | boolean | undefined;

export type BindingHow =
	| "same-name"
	| "same-values"
	| "boolean-flag"
	| "state"
	| "string"
	| "override"
	| "decision"
	| "synonym";

export type Binding =
	| {
			kind: "enum";
			figma: FigmaProp;
			codeProp: string;
			how?: BindingHow;
			values: Array<{
				figma: string;
				code: CodeValue;
				how: "exact" | "synonym" | "default-omitted" | "override" | "unmatched";
			}>;
	  }
	| { kind: "boolean"; figma: FigmaProp; codeProp: string; invert?: boolean; how?: BindingHow }
	| {
			kind: "flags";
			figma: FigmaProp;
			how?: BindingHow;
			flags: Array<{ figmaValue: string; codeProp: string; native?: boolean }>;
	  }
	| { kind: "string"; figma: FigmaProp; codeProp: string; how?: BindingHow }
	| { kind: "children-text"; figma: FigmaProp; how?: BindingHow }
	| {
			kind: "instance";
			figma: FigmaProp;
			target: { prop: string } | "children" | { slot: string };
			gate?: FigmaProp;
			how?: BindingHow;
	  }
	| { kind: "slot"; figma: FigmaProp; target: { prop: string } | "children" | { slot: string }; how?: BindingHow }
	| {
			kind: "nested";
			layer: string;
			path: string[];
			templateId?: string;
			multiple: boolean;
			target: "children" | { prop: string };
			component?: string;
	  }
	| { kind: "omitted"; figma: FigmaProp; reason: string; how?: "gate" | "omitted" | "override" | "decision" };

export interface MappingPlan {
	bindings: Binding[];
	unmatchedFigma: Array<{ name: string; type: FigmaPropType; reason: string }>;
	unmatchedCode: Array<{ name: string; type: string }>;
	nested: Array<{ layer: string; component: string; included: boolean; reason: string }>;
	warnings: string[];
	status: "generated" | "skeleton";
}

/** Props Code Connect snippets leave out even when declared (spec §4.11 step 10). */
const CC_EXCLUDED =
	/^(on[A-Z].*|ref|key|className|class|style|id|tabIndex|role|aria-.*|aria[A-Z].*|data-.*|asChild|as|forceMount|default[A-Z].*|autoFocus|autoComplete|htmlFor|form|name)$/;

const POSITION_START = ["start", "leading", "left", "prefix", "before"];
const POSITION_END = ["end", "trailing", "right", "suffix", "after"];

const CONTENT_GROUPS: string[][] = [
	["label", "text", "title", "heading", "caption"],
	["placeholder"],
	["helpertext", "helper", "hint", "description", "caption"],
	["value"],
];

const camel = (words: string[]) =>
	words.map((w, i) => (i === 0 ? w.toLowerCase() : w[0].toUpperCase() + w.slice(1).toLowerCase())).join("");

interface Bindable {
	name: string;
	kind: CodePropModel["kind"];
	native: boolean;
	prop?: CodePropModel;
}

class Planner {
	readonly plan: MappingPlan = {
		bindings: [],
		unmatchedFigma: [],
		unmatchedCode: [],
		nested: [],
		warnings: [],
		status: "generated",
	};
	private readonly bindable = new Map<string, Bindable>();
	private readonly used = new Set<string>();
	private readonly omitByDecision: Set<string>;
	private readonly pairWith = new Map<string, string[]>();
	private childrenBy: "slot" | "nested" | "children-text" | "instance" | null = null;
	private readonly overrides = new Map<string, PropOverride>();
	private readonly deferredText: Array<{ f: FigmaProp; how: BindingHow }> = [];
	/** Exposed-instance layer → names of its props consumed by step 7. */
	private readonly exposedConsumed = new Map<string, Set<string>>();

	constructor(
		private readonly figma: FigmaComponentContext,
		private readonly code: CodeModel,
		private readonly opts: MappingOptions,
	) {
		for (const p of code.props) this.bindable.set(p.name, { name: p.name, kind: p.kind, native: false, prop: p });
		for (const n of code.nativeProps)
			if (!this.bindable.has(n)) this.bindable.set(n, { name: n, kind: "boolean", native: true });
		this.omitByDecision = new Set(opts.decisions?.omit ?? []);
		for (const [codeProp, figmaName] of Object.entries(opts.decisions?.pairWith ?? {})) {
			const k = norm(figmaName);
			this.pairWith.set(k, [...(this.pairWith.get(k) ?? []), codeProp]);
		}
		const figmaBases = new Set(figma.properties.map((p) => p.base));
		for (const o of opts.overrides) {
			if (!figmaBases.has(o.figmaProperty))
				this.plan.warnings.push(`propMap names a Figma property that doesn't exist: ${o.figmaProperty}`);
			else this.overrides.set(o.figmaProperty, o);
		}
	}

	private free(name: string): Bindable | undefined {
		const b = this.bindable.get(name);
		if (!b || this.used.has(name) || this.omitByDecision.has(name)) return undefined;
		return b;
	}

	/** A free bindable prop of one of `kinds` whose norm equals one of `names`. */
	private findFree(names: string[], kinds: Array<CodePropModel["kind"]>, preferDeclared = true): Bindable | undefined {
		const wanted = names.map(norm).filter(Boolean);
		const pool = [...this.bindable.values()].filter((b) => kinds.includes(b.kind) && this.free(b.name));
		const ordered = preferDeclared ? [...pool.filter((b) => !b.native), ...pool.filter((b) => b.native)] : pool;
		for (const w of wanted) {
			const hit = ordered.find((b) => norm(b.name) === w);
			if (hit) return hit;
		}
		return undefined;
	}

	private take(name: string): void {
		this.used.add(name);
	}

	private unmatched(f: FigmaProp, reason: string): void {
		this.plan.unmatchedFigma.push({ name: f.base, type: f.type, reason });
	}

	private omitted(f: FigmaProp, reason: string, how: "gate" | "omitted" | "override" | "decision" = "omitted"): void {
		this.plan.bindings.push({ kind: "omitted", figma: f, reason, how });
	}

	private warnUndeclared(codeProp: string): void {
		if (codeProp !== "children" && !this.bindable.has(codeProp) && this.code.confidence !== "low")
			this.plan.warnings.push(`override maps to \`${codeProp}\`, which ${this.code.componentName}'s props don't declare`);
	}

	private codeValue(prop: CodePropModel | undefined, v: string): string | number {
		// Numeric literal unions (1 | 2 | 3) render as numbers (`cols={2}`), quoted ones as strings.
		if (prop && /^-?\d+(\.\d+)?$/.test(v) && !/['"`]/.test(prop.typeText)) return Number(v);
		return v;
	}

	/** Exhaustive Figma option → code value map for an enum binding (spec §4.11 value map). */
	private valueMap(f: FigmaProp, prop: CodePropModel | undefined, override?: PropOverride, quiet?: (option: string) => boolean) {
		const values = (prop?.values ?? []).map(String);
		const def = prop?.default;
		const defKnown = def !== undefined;
		const out: Array<{ figma: string; code: CodeValue; how: "exact" | "synonym" | "default-omitted" | "override" | "unmatched" }> = [];
		for (const option of f.options ?? []) {
			const ov = override?.values?.find((v) => v.figma === option);
			if (ov) {
				out.push({ figma: option, code: ov.omit ? undefined : ov.code, how: "override" });
				continue;
			}
			let code: CodeValue;
			let how: "exact" | "synonym" | "default-omitted" | "unmatched" = "unmatched";
			// Exact, then the same word in another case or spelling (Info → info), and
			// only then a synonym: a synonym group (info ~ neutral) must never win over
			// a value the code declares under the option's own name.
			const exact = values.find((v) => v === option) ?? values.find((v) => norm(v) === norm(option));
			const syn = exact === undefined ? values.find((v) => normValue(v) === normValue(option)) : undefined;
			if (exact !== undefined) {
				code = this.codeValue(prop, exact);
				how = "exact";
			} else if (syn !== undefined) {
				code = this.codeValue(prop, syn);
				how = "synonym";
			} else if (normValue(option) === "default" || (defKnown && normValue(option) === normValue(String(def)))) {
				code = this.opts.omitDefaultValues || !defKnown ? undefined : (def as CodeValue);
				how = "default-omitted";
			} else if (quiet?.(option)) {
				// An interaction or runtime state on a state axis bound to an enum:
				// not an author choice, so the prop keeps its default there.
				out.push({ figma: option, code: undefined, how: "default-omitted" });
				continue;
			} else {
				this.plan.warnings.push(`${f.base}=${option} has no code value; the prop is left out for it`);
				out.push({ figma: option, code: undefined, how: "unmatched" });
				continue;
			}
			if (this.opts.omitDefaultValues && defKnown && code !== undefined && code === def) {
				code = undefined;
				how = "default-omitted";
			}
			out.push({ figma: option, code, how });
		}
		return out;
	}

	private booleanPair(options: string[]): { on: string; off: string } | undefined {
		if (options.length !== 2 || !options.every((o) => BOOLEAN_VALUES.has(norm(o)))) return undefined;
		const on = options.find((o) => isTruthyBooleanValue(o));
		const off = options.find((o) => !isTruthyBooleanValue(o));
		return on && off ? { on, off } : undefined;
	}

	private flagCandidates(name: string): string[] {
		const s = stripFlag(name);
		return [name, s, `is${s}`, `has${s}`, `show${s}`, `with${s}`];
	}

	private findBooleanFlag(name: string): Bindable | undefined {
		const hit = this.findFree(this.flagCandidates(name), ["boolean"]);
		if (hit) return hit;
		const s = stripFlag(name);
		return [...this.bindable.values()].find((b) => b.kind === "boolean" && this.free(b.name) && stripFlag(b.name) === s);
	}

	private stateCandidates(value: string): string[] {
		const v = norm(value);
		const base = [value, `is${value}`, `has${value}`];
		if (v === "error" || v === "invalid") base.push("invalid", "error", "hasError", "isInvalid");
		if (v === "loading") base.push("loading", "isLoading", "busy");
		if (v === "readonly") base.push("readOnly");
		return base;
	}

	// ---------------------------------------------------------------- VARIANT

	private bindVariantTo(f: FigmaProp, codeProp: string, how: BindingHow, override?: PropOverride): void {
		const b = this.bindable.get(codeProp);
		this.take(codeProp);
		if (b?.kind === "boolean") {
			const pair = this.booleanPair(f.options ?? []);
			if (pair && !override?.values) {
				this.plan.bindings.push({ kind: "boolean", figma: f, codeProp, how });
				return;
			}
			const flags = (f.options ?? [])
				.filter((o) => {
					const ov = override?.values?.find((v) => v.figma === o);
					if (ov) return ov.code === true;
					return !OFF_VALUES.has(norm(o)) && normValue(o) !== "default";
				})
				.map((o) => ({ figmaValue: o, codeProp, ...(b.native ? { native: true } : {}) }));
			this.plan.bindings.push({ kind: "flags", figma: f, how, flags });
			return;
		}
		this.plan.bindings.push({ kind: "enum", figma: f, codeProp, how, values: this.valueMap(f, b?.prop, override) });
	}

	variant(f: FigmaProp, nameForMatch = f.base): Binding | null {
		const options = f.options ?? [];
		if (options.length <= 1) return this.omittedOrNull(f, "no design decision (one value)");
		if (/^property \d+$/i.test(f.base)) return this.omittedOrNull(f, `unnamed axis '${f.base}' — rename it in Figma`);
		if (RESPONSIVE_AXIS.test(f.base) || (DATA_AXIS.test(f.base) && options.every(isNumericValue)))
			return this.omittedOrNull(f, "viewport/sample-data axis");
		const pair = this.booleanPair(options);
		if (pair) {
			const b = this.findBooleanFlag(nameForMatch);
			if (b) {
				this.take(b.name);
				return this.push({ kind: "boolean", figma: f, codeProp: b.name, how: "boolean-flag" });
			}
		}
		if (STATE_AXIS.test(f.base) && !pair) {
			// "Status" or "Validation State" are often a real enum (status: 'success' |
			// 'error'), not booleans: an enum that covers at least as many of the
			// author-chosen values as the flags do wins (spec §4.11 step 2.4).
			const isInteraction = (raw: string) => {
				const v = norm(baseState(raw));
				return INTERACTION_STATES.has(v) || RUNTIME_STATES.has(v);
			};
			const relevant = options.filter((o) => !isInteraction(o));
			const enumCover = (b: Bindable) => {
				const cv = (b.prop?.values ?? []).map((x) => normValue(String(x)));
				const def = b.prop?.default !== undefined ? normValue(String(b.prop.default)) : undefined;
				return relevant.filter((o) => {
					const n = normValue(o);
					return cv.includes(n) || n === "default" || n === def;
				}).length;
			};
			const bindStateEnum = (b: Bindable, how: "same-name" | "same-values") => {
				this.take(b.name);
				return this.push({ kind: "enum", figma: f, codeProp: b.name, how, values: this.valueMap(f, b.prop, undefined, isInteraction) });
			};
			const flags: Array<{ figmaValue: string; codeProp: string; native?: boolean }> = [];
			const missing: string[] = [];
			const claimed = new Map<string, Bindable>();
			for (const raw of options) {
				const v = baseState(raw);
				if (INTERACTION_STATES.has(norm(v)) || RUNTIME_STATES.has(norm(v))) continue;
				let hit = claimed.get(norm(v));
				if (!hit) {
					const cands = this.stateCandidates(v);
					hit =
						this.findFree(cands, ["boolean"], true) ??
						(this.code.nativeElement && (norm(v) === "error" || norm(v) === "invalid") ? this.free("aria-invalid") : undefined);
					if (hit) claimed.set(norm(v), hit);
				}
				if (hit) flags.push({ figmaValue: raw, codeProp: hit.name, ...(hit.native ? { native: true } : {}) });
				else if (!missing.includes(v)) missing.push(v);
			}
			const flagCover = relevant.filter((o) => claimed.has(norm(baseState(o)))).length;
			const sameNameEnum = this.findFree([nameForMatch], ["enum"]);
			if (sameNameEnum) {
				const cover = enumCover(sameNameEnum);
				if (cover > 0 && cover >= flagCover) return bindStateEnum(sameNameEnum, "same-name");
			}
			if (missing.length && relevant.length) {
				// Flags left values out: an enum whose values cover more of them takes the axis.
				const nonDefault = relevant.filter((o) => normValue(o) !== "default");
				const byValues = [...this.bindable.values()].find((b) => {
					if (b.kind !== "enum" || !this.free(b.name) || nonDefault.length === 0) return false;
					const cv = (b.prop?.values ?? []).map((v) => normValue(String(v)));
					const misses = nonDefault.filter((o) => !cv.includes(normValue(o))).length;
					return misses <= (nonDefault.length >= 2 ? 1 : 0) && enumCover(b) > flagCover;
				});
				if (byValues) return bindStateEnum(byValues, "same-values");
			}
			for (const b of claimed.values()) this.take(b.name);
			for (const v of missing) this.plan.warnings.push(`${f.base}=${v} has no code prop; nothing is emitted for it`);
			if (flags.length) {
				if (missing.length) this.unmatched(f, `no code prop for ${missing.map((v) => `${f.base}=${v}`).join(", ")}`);
				return this.push({ kind: "flags", figma: f, how: "state", flags });
			}
			if (missing.length) {
				this.unmatched(f, `no code prop for ${missing.map((v) => `${f.base}=${v}`).join(", ")}`);
				return null;
			}
			return this.omittedOrNull(f, "interaction states only");
		}
		const sameName = this.findFree([nameForMatch], ["enum"]);
		if (sameName) {
			this.take(sameName.name);
			return this.push({ kind: "enum", figma: f, codeProp: sameName.name, how: "same-name", values: this.valueMap(f, sameName.prop) });
		}
		const nonDefault = options.filter((o) => normValue(o) !== "default");
		const byValues = [...this.bindable.values()].find((b) => {
			if (b.kind !== "enum" || !this.free(b.name) || nonDefault.length === 0) return false;
			const cv = (b.prop?.values ?? []).map((v) => normValue(String(v)));
			const misses = nonDefault.filter((o) => !cv.includes(normValue(o))).length;
			return misses <= (nonDefault.length >= 2 ? 1 : 0);
		});
		if (byValues) {
			this.take(byValues.name);
			return this.push({ kind: "enum", figma: f, codeProp: byValues.name, how: "same-values", values: this.valueMap(f, byValues.prop) });
		}
		// Base value + flags: Shape=Label|Dot ↔ isDot.
		const flagged = options.map((o) => ({ o, b: this.findFree(this.stateCandidates(o).concat([`is${o}${f.base}`]), ["boolean"]) }));
		const mapped = flagged.filter((x) => x.b);
		if (mapped.length >= 1 && flagged.length - mapped.length <= 1) {
			const flags = mapped.map((x) => ({ figmaValue: x.o, codeProp: (x.b as Bindable).name, ...((x.b as Bindable).native ? { native: true } : {}) }));
			for (const x of mapped) this.take((x.b as Bindable).name);
			return this.push({ kind: "flags", figma: f, how: "boolean-flag", flags });
		}
		this.unmatched(f, "no code prop with these values");
		return null;
	}

	private omittedOrNull(f: FigmaProp, reason: string): Binding | null {
		if (f.via) return null;
		this.omitted(f, reason);
		return null;
	}

	private push(b: Binding): Binding {
		this.plan.bindings.push(b);
		return b;
	}

	// ---------------------------------------------------------------- BOOLEAN

	boolean(f: FigmaProp, nameForMatch = f.base): Binding | null {
		const b = this.findBooleanFlag(nameForMatch);
		if (b) {
			this.take(b.name);
			return this.push({ kind: "boolean", figma: f, codeProp: b.name, how: "boolean-flag" });
		}
		const m = nameForMatch.match(/^(?:show|has)\s+(.+)$/i);
		if (m) {
			const subject = m[1].replace(/\s+(\w)/g, (_, c: string) => c.toUpperCase());
			const hide = this.findFree([`hide${subject}`], ["boolean"]);
			if (hide) {
				this.take(hide.name);
				return this.push({ kind: "boolean", figma: f, codeProp: hide.name, invert: true, how: "boolean-flag" });
			}
		}
		return null;
	}

	// ---------------------------------------------------------------- TEXT

	text(f: FigmaProp, nameForMatch = f.base, onlyText = false): Binding | null {
		// "titleText" / "Title text" / "description_label" name the text of `title` / `description`:
		// match the name without that suffix too (exact names only), so the property claims its prop
		// before a nested instance's text can take it as a synonym (found live: titleText went
		// unmapped while an exposed link's "text" was bound to title).
		const stripped = nameForMatch.replace(/[\s_-]*(?:text|label|string)$/i, "");
		const names = stripped && stripped !== nameForMatch ? [nameForMatch, stripped] : [nameForMatch];
		const direct = this.findFree(names, ["string"]);
		if (direct) {
			this.take(direct.name);
			return this.push({ kind: "string", figma: f, codeProp: direct.name, how: "string" });
		}
		// Synonyms use the full name only: "Caption Text" shouldn't become a label through "caption".
		const n = norm(nameForMatch);
		for (const group of CONTENT_GROUPS) {
			if (!group.includes(n)) continue;
			const hit = [...this.bindable.values()].find((b) => b.kind === "string" && this.free(b.name) && group.includes(norm(b.name)));
			if (hit) {
				this.take(hit.name);
				return this.push({ kind: "string", figma: f, codeProp: hit.name, how: "synonym" });
			}
		}
		if (this.code.acceptsChildren && (/^(label|text|content|title|children|value)$/i.test(nameForMatch) || onlyText)) {
			this.deferredText.push({ f, how: "string" });
			return { kind: "children-text", figma: f };
		}
		return null;
	}

	// ---------------------------------------------------------------- INSTANCE_SWAP / SLOT

	private nodePropFor(base: string): Bindable | undefined {
		const words = base.trim().split(/\s+/).filter(Boolean);
		const lower = words.map((w) => w.toLowerCase());
		const startIdx = lower.findIndex((w) => POSITION_START.includes(w));
		const endIdx = lower.findIndex((w) => POSITION_END.includes(w));
		const posIdx = startIdx >= 0 ? startIdx : endIdx;
		const cands: string[] = [];
		if (posIdx >= 0) {
			const group = startIdx >= 0 ? POSITION_START : POSITION_END;
			const subject = words.filter((_, i) => i !== posIdx);
			if (subject.length) {
				for (const pos of group) {
					cands.push(camel([pos, ...subject]), camel([...subject, pos]));
				}
			}
		}
		cands.push(base);
		return this.findFree(cands, ["node"]);
	}

	private cemSlotFor(base: string): string | undefined {
		if (this.code.framework !== "web-components") return undefined;
		return this.code.slots.find((s) => s && (norm(s) === norm(base) || norm(s) === stripFlag(base)));
	}

	instanceSwap(f: FigmaProp): Binding | null {
		const p = this.nodePropFor(f.base);
		if (p) {
			this.take(p.name);
			return this.push({ kind: "instance", figma: f, target: { prop: p.name } });
		}
		const slot = this.cemSlotFor(f.base);
		if (slot !== undefined) return this.push({ kind: "instance", figma: f, target: { slot } });
		this.unmatched(f, "no node prop for this instance swap (instance swaps are never routed into children automatically)");
		return null;
	}

	slot(f: FigmaProp, onlySlot: boolean): Binding | null {
		const p = this.findFree([f.base], ["node"]);
		if (p) {
			this.take(p.name);
			return this.push({ kind: "slot", figma: f, target: { prop: p.name } });
		}
		if (this.code.acceptsChildren && !this.childrenBy && (/^(content|children|body|default|items)$/i.test(f.base) || onlySlot)) {
			this.childrenBy = "slot";
			return this.push({ kind: "slot", figma: f, target: "children" });
		}
		const named = this.cemSlotFor(f.base);
		if (named !== undefined) return this.push({ kind: "slot", figma: f, target: { slot: named } });
		if (this.code.framework === "web-components" && onlySlot && this.code.slots.includes("") && !this.childrenBy) {
			this.childrenBy = "slot";
			return this.push({ kind: "slot", figma: f, target: { slot: "" } });
		}
		this.unmatched(f, "no node prop or slot for this slot");
		return null;
	}

	// ---------------------------------------------------------------- overrides

	applyOverride(f: FigmaProp, o: PropOverride): void {
		if (o.omit) {
			this.omitted(f, "omitted by propMap", "override");
			return;
		}
		const codeProp = o.codeProp;
		if (!codeProp) {
			if (o.values && f.type === "VARIANT") {
				// Values only: run the automatic mapping, then apply the listed values verbatim.
				const before = this.plan.bindings.length;
				this.variant(f);
				const b = this.plan.bindings[before];
				if (b?.kind === "enum") b.values = this.valueMap(f, this.bindable.get(b.codeProp)?.prop, o);
				return;
			}
			this.dispatch(f);
			return;
		}
		this.warnUndeclared(codeProp);
		switch (f.type) {
			case "VARIANT":
				if (codeProp === "children") {
					this.plan.warnings.push(`propMap can't route the VARIANT ${f.base} into children.`);
					this.unmatched(f, "a VARIANT can't be rendered as children");
					return;
				}
				this.bindVariantTo(f, codeProp, "override", o);
				return;
			case "BOOLEAN":
				this.take(codeProp);
				this.push({ kind: "boolean", figma: f, codeProp, how: "override" });
				return;
			case "TEXT":
				if (codeProp === "children") {
					if (this.childrenBy) {
						this.plan.warnings.push(`children is already taken; ${f.base} can't also render as children.`);
						this.unmatched(f, "children already taken");
						return;
					}
					this.childrenBy = "children-text";
					this.push({ kind: "children-text", figma: f, how: "override" });
					return;
				}
				this.take(codeProp);
				this.push({ kind: "string", figma: f, codeProp, how: "override" });
				return;
			case "INSTANCE_SWAP":
			case "SLOT": {
				let target: { prop: string } | "children";
				if (codeProp === "children") {
					if (this.childrenBy) {
						this.plan.warnings.push(`children is already taken; ${f.base} can't also render as children.`);
						this.unmatched(f, "children already taken");
						return;
					}
					this.childrenBy = f.type === "SLOT" ? "slot" : "instance";
					target = "children";
				} else {
					this.take(codeProp);
					target = { prop: codeProp };
				}
				this.push(f.type === "SLOT" ? { kind: "slot", figma: f, target, how: "override" } : { kind: "instance", figma: f, target, how: "override" });
				return;
			}
		}
	}

	dispatch(f: FigmaProp): void {
		const paired = this.pairWith.get(norm(f.base))?.find((c) => this.bindable.has(c) && !this.used.has(c));
		if (paired) {
			if (f.type === "VARIANT") this.bindVariantTo(f, paired, "decision");
			else if (f.type === "BOOLEAN") {
				this.take(paired);
				this.push({ kind: "boolean", figma: f, codeProp: paired, how: "decision" });
			} else if (f.type === "TEXT") {
				this.take(paired);
				this.push({ kind: "string", figma: f, codeProp: paired, how: "decision" });
			} else {
				this.take(paired);
				this.push(f.type === "SLOT" ? { kind: "slot", figma: f, target: { prop: paired }, how: "decision" } : { kind: "instance", figma: f, target: { prop: paired }, how: "decision" });
			}
			return;
		}
		switch (f.type) {
			case "VARIANT":
				this.variant(f);
				return;
			case "BOOLEAN":
				if (!this.boolean(f)) this.pendingBooleans.push(f);
				return;
			case "TEXT": {
				const onlyText = this.figma.properties.filter((p) => p.type === "TEXT").length === 1;
				if (!this.text(f, f.base, onlyText)) this.unmatched(f, "no string prop for this text");
				return;
			}
			case "INSTANCE_SWAP":
				this.instanceSwap(f);
				return;
			case "SLOT":
				this.slot(f, this.figma.properties.filter((p) => p.type === "SLOT").length === 1);
				return;
		}
	}

	readonly pendingBooleans: FigmaProp[] = [];

	// ---------------------------------------------------------------- exposed instances (step 7)

	exposed(): void {
		for (const d of this.figma.descendants) {
			if (d.type !== "INSTANCE" || !d.isExposedInstance || !d.exposedProps?.length) continue;
			const consumed = new Set<string>();
			const texts = d.exposedProps.filter((p) => p.type === "TEXT");
			for (const ep of d.exposedProps) {
				const prop: FigmaProp = { ...ep, via: { layer: d.name, path: d.path } };
				const cands = [`${d.name} ${ep.base}`, ...(ep.type === "TEXT" && texts.length === 1 ? [d.name] : []), ep.base];
				let bound: Binding | null = null;
				for (const name of cands) {
					if (ep.type === "TEXT") bound = this.textNoChildren(prop, name);
					else if (ep.type === "BOOLEAN") bound = this.boolean(prop, name);
					else if (ep.type === "VARIANT") bound = this.variantQuiet(prop, name);
					if (bound) break;
				}
				if (!bound && ep.type === "TEXT" && texts.length === 1 && this.code.acceptsChildren && /^(label|text|content|title|children|value)$/i.test(d.name)) {
					this.deferredText.push({ f: prop, how: "string" });
					bound = { kind: "children-text", figma: prop };
				}
				if (bound) consumed.add(ep.base);
			}
			this.exposedConsumed.set(d.name, consumed);
		}
	}

	private textNoChildren(f: FigmaProp, name: string): Binding | null {
		const before = this.deferredText.length;
		const r = this.text(f, name, false);
		if (r?.kind === "children-text") {
			this.deferredText.splice(before, 1);
			return null;
		}
		return r;
	}

	/** VARIANT matching for an exposed prop: no unmatched/omitted entries on failure. */
	private variantQuiet(f: FigmaProp, name: string): Binding | null {
		const um = this.plan.unmatchedFigma.length;
		const wn = this.plan.warnings.length;
		const r = this.variant(f, name);
		if (!r) {
			this.plan.unmatchedFigma.length = um;
			this.plan.warnings.length = wn;
		}
		return r;
	}

	// ---------------------------------------------------------------- nested (step 9)

	nested(): void {
		const mode = this.opts.nestedInstances;
		const instances = this.figma.descendants.filter((d) => d.type === "INSTANCE");
		const groups = new Map<string, FigmaDescendant[]>();
		for (const d of instances) groups.set(d.name, [...(groups.get(d.name) ?? []), d]);
		for (const [layer, list] of groups) {
			const d = list[0];
			const component = d.mainComponent?.setName || d.mainComponent?.name || layer;
			if (d.boundTo?.mainComponent) continue; // an instance swap renders it
			if (mode === "none") {
				this.plan.nested.push({ layer, component, included: false, reason: "nestedInstances: none" });
				continue;
			}
			let include = false;
			let templateId: string | undefined;
			let reason = "";
			if (d.isExposedInstance) {
				const consumed = this.exposedConsumed.get(layer);
				const all = d.exposedProps?.length ?? 0;
				if (consumed && all > 0 && consumed.size >= all) continue; // fully expressed through its props
				include = true;
				if (d.mainComponent) templateId = this.opts.connectedNested?.({ key: d.mainComponent.key, setKey: d.mainComponent.setKey, id: d.mainComponent.id })?.templateId;
				reason = "exposed instance";
			} else if (mode === "connected") {
				if (d.depth > 2) {
					this.plan.nested.push({ layer, component, included: false, reason: "nested deeper than 2 levels" });
					continue;
				}
				if (d.boundTo && Object.keys(d.boundTo).length) {
					this.plan.nested.push({ layer, component, included: false, reason: "driven by a component property" });
					continue;
				}
				const conn = d.mainComponent ? this.opts.connectedNested?.({ key: d.mainComponent.key, setKey: d.mainComponent.setKey, id: d.mainComponent.id }) : null;
				if (!conn) {
					this.plan.nested.push({ layer, component, included: false, reason: `no Code Connect for ${component}; connect it first so it renders here` });
					continue;
				}
				include = true;
				templateId = conn.templateId;
				reason = "has Code Connect with the same label";
			} else {
				this.plan.nested.push({ layer, component, included: false, reason: "not an exposed instance (nestedInstances: exposed)" });
				continue;
			}
			if (!include) continue;
			if (!this.code.acceptsChildren) {
				this.plan.nested.push({ layer, component, included: false, reason: `${this.code.componentName} takes no children` });
				continue;
			}
			if (this.childrenBy) {
				this.plan.nested.push({ layer, component, included: false, reason: "children already taken" });
				continue;
			}
			const multiple = list.length > 1;
			if (multiple && !templateId) {
				this.plan.nested.push({ layer, component, included: false, reason: `repeated ${component} instances need Code Connect with a template id to render as a list` });
				continue;
			}
			this.childrenBy = "nested";
			this.plan.bindings.push({ kind: "nested", layer, path: d.path, ...(templateId ? { templateId } : {}), multiple, target: "children", component });
			this.plan.nested.push({ layer, component, included: true, reason });
		}
	}

	// ---------------------------------------------------------------- children-text (deferred)

	finishText(): void {
		for (const { f } of this.deferredText) {
			const idx = this.plan.bindings.findIndex((b) => b.kind === "children-text" && b.figma === f);
			if (!this.childrenBy) {
				this.childrenBy = "children-text";
				if (idx < 0) this.plan.bindings.push({ kind: "children-text", figma: f, how: "string" });
				continue;
			}
			if (idx >= 0) this.plan.bindings.splice(idx, 1);
			if (!f.via) this.unmatched(f, "no string prop for this text (children are taken)");
		}
	}

	// ---------------------------------------------------------------- gates

	gates(): void {
		const covers = (prefix: string[], path: string[]) =>
			prefix.length <= path.length && prefix.every((n, i) => path[i] === n);
		for (const b of this.pendingBooleans) {
			const visible = (b.drives ?? []).filter((d) => d.field === "visible").map((d) => d.layerPath);
			let gated = false;
			for (const binding of this.plan.bindings) {
				if (binding.kind === "instance") {
					const swapped = (binding.figma.drives ?? []).filter((d) => d.field === "mainComponent").map((d) => d.layerPath);
					if (!binding.gate && visible.some((v) => swapped.some((s) => covers(v, s)))) {
						binding.gate = b;
						this.omitted(b, `shows or hides ${binding.figma.base}; used as its gate`, "gate");
						gated = true;
						break;
					}
				} else if (binding.kind === "slot") {
					const slotPaths = (binding.figma.drives ?? []).filter((d) => d.field === "slotContentId").map((d) => d.layerPath);
					if (visible.some((v) => slotPaths.some((s) => covers(v, s)))) {
						this.omitted(b, `shows or hides the ${binding.figma.base} slot; the slot covers it`, "gate");
						gated = true;
						break;
					}
				} else if (binding.kind === "nested") {
					const lp = [...binding.path, binding.layer];
					if (visible.some((v) => covers(v, lp))) {
						this.omitted(b, `shows or hides ${binding.layer}; the nested instance covers it`, "gate");
						gated = true;
						break;
					}
				}
			}
			if (!gated) {
				// Exposed instances expressed through their props also count.
				const exposedHit = [...this.exposedConsumed.entries()].find(([layer, consumed]) => {
					if (consumed.size === 0) return false;
					const d = this.figma.descendants.find((x) => x.name === layer && x.isExposedInstance);
					return d && visible.some((v) => covers(v, [...d.path, d.name]));
				});
				if (exposedHit) {
					this.omitted(b, `shows or hides ${exposedHit[0]}; covered by its props`, "gate");
					continue;
				}
				this.unmatched(b, "content toggle with no code prop");
			}
		}
	}

	// ---------------------------------------------------------------- code-only (step 10)

	codeOnly(): void {
		for (const p of this.code.props) {
			if (this.used.has(p.name) || this.omitByDecision.has(p.name)) continue;
			if (!["enum", "boolean", "string", "node"].includes(p.kind)) continue;
			if (RUNTIME_PROPS.has(norm(p.name)) || CC_EXCLUDED.test(p.name)) continue;
			if (this.opts.decisions?.publicProps && !this.opts.decisions.publicProps.includes(p.name)) continue;
			this.plan.unmatchedCode.push({ name: p.name, type: p.kind });
		}
	}

	duplicates(): void {
		const seen = new Map<string, FigmaPropType>();
		for (const p of this.figma.properties) {
			const prev = seen.get(p.base);
			if (prev !== undefined)
				this.plan.warnings.push(`two Figma properties share the base name '${p.base}'; templates can't tell them apart — rename one`);
			else seen.set(p.base, p.type);
		}
	}

	run(): MappingPlan {
		this.duplicates();
		const order: FigmaPropType[] = ["VARIANT", "BOOLEAN", "INSTANCE_SWAP", "SLOT", "TEXT"];
		for (const type of order) {
			for (const f of this.figma.properties.filter((p) => p.type === type)) {
				const o = this.overrides.get(f.base);
				if (o) this.applyOverride(f, o);
				else this.dispatch(f);
			}
		}
		this.exposed();
		this.nested();
		this.finishText();
		this.gates();
		this.codeOnly();
		this.plan.bindings = sortBindings(this.plan.bindings);
		return this.plan;
	}
}

const KIND_ORDER: Record<Binding["kind"], number> = {
	enum: 0,
	boolean: 1,
	flags: 2,
	string: 3,
	instance: 4,
	slot: 5,
	"children-text": 6,
	nested: 7,
	omitted: 8,
};

/** Plan order for attributes: enum → boolean → flags → string → instance/slot props → children. */
function sortBindings(bindings: Binding[]): Binding[] {
	return bindings
		.map((b, i) => ({ b, i }))
		.sort((x, y) => KIND_ORDER[x.b.kind] - KIND_ORDER[y.b.kind] || x.i - y.i)
		.map((x) => x.b);
}

/** Skeleton plan: no code component, so every property is listed for the author to wire. */
function skeletonPlan(figma: FigmaComponentContext): MappingPlan {
	return {
		bindings: [],
		unmatchedFigma: figma.properties.map((p) => ({ name: p.base, type: p.type, reason: "no code component found" })),
		unmatchedCode: [],
		nested: [],
		warnings: ["No code component was found, so only a skeleton was produced; pass codeComponent.path."],
		status: "skeleton",
	};
}

export function planMapping(figma: FigmaComponentContext, code: CodeModel | null, opts: MappingOptions): MappingPlan {
	if (!code) return skeletonPlan(figma);
	return new Planner(figma, code, opts).run();
}

/** Bindable code prop names (declared props plus inherited native-element props). */
export function bindableNames(code: CodeModel): Set<string> {
	return new Set([...code.props.map((p) => p.name), ...code.nativeProps]);
}

export interface MappingReportEntry {
	figmaProperty: string;
	figmaType: FigmaPropType;
	codeProp?: string;
	how:
		| "same-name"
		| "same-values"
		| "boolean-flag"
		| "state"
		| "native"
		| "string"
		| "children"
		| "instance-prop"
		| "slot"
		| "nested"
		| "exposed"
		| "gate"
		| "override"
		| "decision"
		| "omitted";
	values?: Array<{ figma: string; code?: string | number | boolean; omitted?: boolean; how: string }>;
	note?: string;
}

/** The per-property mapping report of the generate result (spec §6.1.4). */
export function mappingReport(plan: MappingPlan): MappingReportEntry[] {
	const out: MappingReportEntry[] = [];
	const name = (f: FigmaProp) => (f.via ? `${f.via.layer} → ${f.base}` : f.base);
	const viaNote = (f: FigmaProp) => (f.via ? `exposed instance ${f.via.layer}` : undefined);
	const pick = (how: BindingHow | undefined, fallback: MappingReportEntry["how"], f: FigmaProp): MappingReportEntry["how"] =>
		f.via ? "exposed" : how === "override" ? "override" : how === "decision" ? "decision" : fallback;
	for (const b of plan.bindings) {
		switch (b.kind) {
			case "enum":
				out.push({
					figmaProperty: name(b.figma),
					figmaType: b.figma.type,
					codeProp: b.codeProp,
					how: pick(b.how, b.how === "same-values" ? "same-values" : "same-name", b.figma),
					values: b.values.map((v) => ({ figma: v.figma, ...(v.code !== undefined ? { code: v.code } : { omitted: true }), how: v.how })),
					...(viaNote(b.figma) ? { note: viaNote(b.figma) } : {}),
				});
				break;
			case "boolean":
				out.push({
					figmaProperty: name(b.figma),
					figmaType: b.figma.type,
					codeProp: b.codeProp,
					how: pick(b.how, "boolean-flag", b.figma),
					...(b.invert ? { note: "inverted (Figma on = prop off)" } : viaNote(b.figma) ? { note: viaNote(b.figma) } : {}),
				});
				break;
			case "flags":
				out.push({
					figmaProperty: name(b.figma),
					figmaType: b.figma.type,
					codeProp: [...new Set(b.flags.map((x) => x.codeProp))].join(", "),
					how: pick(b.how, b.flags.some((x) => x.native) ? "native" : b.how === "state" ? "state" : "boolean-flag", b.figma),
					values: b.flags.map((x) => ({ figma: x.figmaValue, code: true, how: x.native ? `native ${x.codeProp}` : x.codeProp })),
				});
				break;
			case "string":
				out.push({ figmaProperty: name(b.figma), figmaType: b.figma.type, codeProp: b.codeProp, how: pick(b.how, "string", b.figma), ...(viaNote(b.figma) ? { note: viaNote(b.figma) } : {}) });
				break;
			case "children-text":
				out.push({ figmaProperty: name(b.figma), figmaType: b.figma.type, codeProp: "children", how: pick(b.how, "children", b.figma) });
				break;
			case "instance":
				out.push({
					figmaProperty: b.figma.base,
					figmaType: b.figma.type,
					codeProp: typeof b.target === "string" ? "children" : "prop" in b.target ? b.target.prop : `slot "${b.target.slot}"`,
					how: pick(b.how, typeof b.target === "object" && "slot" in b.target ? "slot" : "instance-prop", b.figma),
					...(b.gate ? { note: `shown when ${b.gate.base} is on` } : {}),
				});
				break;
			case "slot":
				out.push({
					figmaProperty: b.figma.base,
					figmaType: b.figma.type,
					codeProp: typeof b.target === "string" ? "children" : "prop" in b.target ? b.target.prop : `slot "${b.target.slot}"`,
					how: pick(b.how, "slot", b.figma),
				});
				break;
			case "omitted":
				out.push({
					figmaProperty: name(b.figma),
					figmaType: b.figma.type,
					how: b.how === "gate" ? "gate" : b.how === "override" ? "override" : b.how === "decision" ? "decision" : "omitted",
					note: b.reason,
				});
				break;
			case "nested":
				break;
		}
	}
	return out;
}
