/**
 * Static, non-executing renderer for Code Connect templates (spec §4.14).
 *
 * `node:vm` is not a sandbox, and templates come from repos, so nothing here
 * calls eval, Function, vm or a child process. A recursive-descent parser over
 * the shared tokenizer builds a small AST for a defined subset of the template
 * language, and an interpreter evaluates it against a captured instance. Any
 * construct outside the subset makes the render `unsupported` (with its line),
 * and the caller shows the template source instead of guessing.
 *
 * Results are honest about what isn't exact: slot references become
 * placeholders, nested instances without Code Connect become an "Unmapped"
 * comment (never an invented `<Name />`), and each such case is listed as an
 * approximation.
 */

import { type Token, tokenize } from "./js-tokenizer.js";
import { LIMITS } from "./limits.js";
import { BOOLEAN_VALUES, isTruthyBooleanValue, norm } from "./parity-helpers.js";
import { commentText } from "./text-safety.js";
import type { Approximation, CapturedInstance, CodeConnectDoc, FigmaComponentContext } from "./types.js";

export interface RenderContext {
	/** The Code Connect doc for a nested main component, or null. */
	resolveDoc: (main: CapturedInstance["main"]) => CodeConnectDoc | null;
	/** Snippet language, used for placeholder comments: jsx/tsx → {/* *\/}, html → <!-- -->. */
	language: string;
	depth?: number;
	/** Map tool only: render slot contents through their docs instead of placeholders. */
	expandSlots?: boolean;
}

export interface RenderResult {
	status: "rendered" | "unsupported" | "error";
	code?: string;
	imports: string[];
	notes: string[];
	approximations: Approximation[];
	unsupportedAt?: { line: number; construct: string };
	/** Component names of nested instances that have no Code Connect. */
	unmapped: string[];
	/** The nested captures behind `unmapped`: each one the snippet shows an "Unmapped" placeholder for. */
	unmappedCaptures: CapturedInstance[];
}

// ---------------------------------------------------------------------------
// AST
// ---------------------------------------------------------------------------

type Expr =
	| { k: "lit"; v: string | number | boolean | null | undefined; line: number }
	| { k: "id"; name: string; line: number }
	| { k: "tpl"; tag: string | null; tagObj?: Expr; quasis: string[]; exprs: Expr[]; line: number }
	| { k: "obj"; entries: Array<{ key: string; value: Expr }>; line: number }
	| { k: "arr"; items: Expr[]; line: number }
	| { k: "member"; obj: Expr; prop: string; optional: boolean; line: number }
	| { k: "index"; obj: Expr; index: number; line: number }
	| { k: "call"; callee: Expr; args: Expr[]; line: number }
	| { k: "arrow"; param: string | null; body: Expr; line: number }
	| { k: "cond"; test: Expr; then: Expr; else: Expr; line: number }
	| { k: "bin"; op: string; l: Expr; r: Expr; line: number }
	| { k: "not"; e: Expr; line: number };

type Stmt =
	| { k: "figma"; name: string; line: number }
	| { k: "decl"; name: string; init?: Expr; line: number }
	| { k: "assign"; name: string; value: Expr; line: number }
	| { k: "if"; test: Expr; then: Stmt[]; else?: Stmt[]; line: number }
	| { k: "export"; value: Expr; line: number };

class Unsupported extends Error {
	constructor(
		readonly line: number,
		readonly construct: string,
	) {
		super(`Unsupported: ${construct} (line ${line})`);
	}
}

class RenderError extends Error {}

const TAGS = new Set(["code", "tsx", "html", "swift", "kotlin"]);

class Parser {
	private i = 0;
	constructor(private readonly t: Token[]) {}

	private peek(o = 0): Token | undefined {
		return this.t[this.i + o];
	}
	private line(): number {
		return this.peek()?.line ?? this.t[this.t.length - 1]?.line ?? 1;
	}
	private isP(v: string, o = 0): boolean {
		const tok = this.peek(o);
		return tok?.type === "punct" && tok.value === v;
	}
	private isW(v: string, o = 0): boolean {
		const tok = this.peek(o);
		return !!tok && (tok.type === "ident" || tok.type === "keyword") && tok.value === v;
	}
	private eat(v: string): void {
		if (!this.isP(v)) throw new Unsupported(this.line(), `expected "${v}" but found "${this.peek()?.value ?? "end of file"}"`);
		this.i++;
	}
	private eof(): boolean {
		return this.i >= this.t.length;
	}

	program(): Stmt[] {
		const out: Stmt[] = [];
		while (!this.eof()) {
			const s = this.statement();
			if (s) out.push(...s);
		}
		return out;
	}

	private semi(): void {
		if (this.isP(";")) this.i++;
	}

	private statement(): Stmt[] | null {
		const tok = this.peek();
		if (!tok) return null;
		const line = tok.line;
		if (this.isP(";")) {
			this.i++;
			return null;
		}
		if (this.isW("import")) {
			if (this.isW("type", 1) && !this.isW("from", 2)) {
				// import type … from '…': types only, skipped.
				while (!this.eof() && !(this.peek()?.type === "string" && this.isW("from", -1))) this.i++;
				this.i++;
				this.semi();
				return null;
			}
			if (this.peek(1)?.type === "ident" && this.isW("from", 2) && this.peek(3)?.type === "string" && this.peek(3)?.value === "figma") {
				const name = (this.peek(1) as Token).value;
				this.i += 4;
				this.semi();
				return [{ k: "figma", name, line }];
			}
			throw new Unsupported(line, "import of a helper module");
		}
		if (this.isW("export")) {
			if (!this.isW("default", 1)) throw new Unsupported(line, "named export");
			this.i += 2;
			if (!this.isP("{")) throw new Unsupported(line, "export default of something other than an object literal");
			const value = this.expr();
			this.semi();
			return [{ k: "export", value, line }];
		}
		if (this.isW("const") || this.isW("let") || this.isW("var")) {
			this.i++;
			const out: Stmt[] = [];
			for (;;) {
				const name = this.peek();
				if (name?.type !== "ident") throw new Unsupported(this.line(), "destructuring declaration");
				this.i++;
				if (this.isP(":")) throw new Unsupported(this.line(), "type annotation");
				if (this.isP("=")) {
					this.i++;
					if (this.isW("require") && this.isP("(", 1) && this.peek(2)?.type === "string") {
						if (this.peek(2)?.value !== "figma" || !this.isP(")", 3)) throw new Unsupported(this.line(), `require('${this.peek(2)?.value}')`);
						this.i += 4;
						out.push({ k: "figma", name: name.value, line });
					} else out.push({ k: "decl", name: name.value, init: this.expr(), line });
				} else out.push({ k: "decl", name: name.value, line });
				if (this.isP(",")) {
					this.i++;
					continue;
				}
				break;
			}
			this.semi();
			return out;
		}
		if (this.isW("if")) {
			this.i++;
			this.eat("(");
			const test = this.expr();
			this.eat(")");
			const then = this.block();
			let els: Stmt[] | undefined;
			if (this.isW("else")) {
				this.i++;
				els = this.isW("if") ? (this.statement() ?? []) : this.block();
			}
			return [{ k: "if", test, then, ...(els ? { else: els } : {}), line }];
		}
		if (tok.type === "ident" && this.isP("=", 1)) {
			this.i += 2;
			const value = this.expr();
			this.semi();
			return [{ k: "assign", name: tok.value, value, line }];
		}
		const names: Record<string, string> = {
			function: "function declaration",
			for: "loop",
			while: "loop",
			do: "loop",
			class: "class",
			switch: "switch",
			try: "try/catch",
			return: "return",
			throw: "throw",
		};
		throw new Unsupported(line, names[tok.value] ?? (tok.value === "eval" ? "eval" : `statement starting with "${tok.value.slice(0, 40)}"`));
	}

	private block(): Stmt[] {
		if (!this.isP("{")) throw new Unsupported(this.line(), "if without braces");
		this.i++;
		const out: Stmt[] = [];
		while (!this.isP("}")) {
			if (this.eof()) throw new Unsupported(this.line(), "unterminated block");
			const s = this.statement();
			if (!s) continue;
			for (const st of s) {
				if (st.k === "export" || st.k === "figma") throw new Unsupported(st.line, "import or export inside a block");
				out.push(st);
			}
		}
		this.i++;
		return out;
	}

	expr(): Expr {
		const line = this.line();
		const test = this.or();
		if (this.isP("?")) {
			this.i++;
			const then = this.expr();
			this.eat(":");
			const els = this.expr();
			return { k: "cond", test, then, else: els, line };
		}
		return test;
	}

	private or(): Expr {
		let l = this.and();
		while (this.isP("||") || this.isP("??")) {
			const op = (this.peek() as Token).value;
			const line = this.line();
			this.i++;
			l = { k: "bin", op, l, r: this.and(), line };
		}
		return l;
	}

	private and(): Expr {
		let l = this.eq();
		while (this.isP("&&")) {
			const line = this.line();
			this.i++;
			l = { k: "bin", op: "&&", l, r: this.eq(), line };
		}
		return l;
	}

	private eq(): Expr {
		let l = this.unary();
		while (this.isP("===") || this.isP("!==") || this.isP("==") || this.isP("!=")) {
			const op = (this.peek() as Token).value;
			const line = this.line();
			this.i++;
			l = { k: "bin", op, l, r: this.unary(), line };
		}
		for (const op of ["<", ">", "<=", ">=", "+", "-", "*", "/", "%", "instanceof", "in"]) {
			if (this.isP(op) || this.isW(op)) throw new Unsupported(this.line(), `operator ${op}`);
		}
		return l;
	}

	private unary(): Expr {
		const line = this.line();
		if (this.isP("!")) {
			this.i++;
			return { k: "not", e: this.unary(), line };
		}
		if (this.isP("-") && this.peek(1)?.type === "number") {
			this.i++;
			const n = Number((this.peek() as Token).value.replace(/_/g, ""));
			this.i++;
			return { k: "lit", v: -n, line };
		}
		return this.postfix();
	}

	private postfix(): Expr {
		let e = this.primary();
		for (;;) {
			const line = this.line();
			if (this.isP(".") || this.isP("?.")) {
				const optional = this.isP("?.");
				this.i++;
				const name = this.peek();
				if (!name || (name.type !== "ident" && name.type !== "keyword")) {
					throw new Unsupported(line, optional && this.isP("(") ? "optional call" : "computed member access");
				}
				this.i++;
				e = { k: "member", obj: e, prop: name.value, optional, line };
				continue;
			}
			if (this.isP("(")) {
				this.i++;
				const args: Expr[] = [];
				while (!this.isP(")")) {
					if (this.isP("...")) throw new Unsupported(this.line(), "spread");
					args.push(this.expr());
					if (this.isP(",")) this.i++;
					else if (!this.isP(")")) throw new Unsupported(this.line(), "malformed argument list");
				}
				this.i++;
				e = { k: "call", callee: e, args, line };
				continue;
			}
			if (this.isP("[")) {
				const n = this.peek(1);
				if (n?.type !== "number" || !this.isP("]", 2)) throw new Unsupported(line, "computed member access");
				this.i += 3;
				e = { k: "index", obj: e, index: Number(n.value), line };
				continue;
			}
			const tok = this.peek();
			if (tok && (tok.type === "template-full" || tok.type === "template-start")) {
				// Tagged template: only figma.code / tsx / html / swift / kotlin.
				if (e.k === "member" && TAGS.has(e.prop) && e.obj.k === "id") {
					const tagObj = e.obj;
					const tpl = this.template();
					e = { ...tpl, tag: e.prop, tagObj, line };
					continue;
				}
				throw new Unsupported(line, "tagged template other than figma.code/tsx/html/swift/kotlin");
			}
			return e;
		}
	}

	private template(): Expr & { k: "tpl" } {
		const tok = this.peek() as Token;
		const line = tok.line;
		if (tok.type === "template-full") {
			this.i++;
			return { k: "tpl", tag: null, quasis: [tok.value], exprs: [], line };
		}
		const quasis = [tok.value];
		const exprs: Expr[] = [];
		this.i++;
		for (;;) {
			exprs.push(this.expr());
			const t = this.peek();
			if (t?.type === "template-middle") {
				quasis.push(t.value);
				this.i++;
				continue;
			}
			if (t?.type === "template-end") {
				quasis.push(t.value);
				this.i++;
				break;
			}
			throw new Unsupported(this.line(), "malformed template literal");
		}
		return { k: "tpl", tag: null, quasis, exprs, line };
	}

	private primary(): Expr {
		const tok = this.peek();
		const line = this.line();
		if (!tok) throw new Unsupported(line, "unexpected end of file");
		switch (tok.type) {
			case "string":
				this.i++;
				return { k: "lit", v: tok.value, line };
			case "number": {
				this.i++;
				const n = Number(tok.value.replace(/_/g, ""));
				if (!Number.isFinite(n)) throw new Unsupported(line, "number literal");
				return { k: "lit", v: n, line };
			}
			case "template-full":
			case "template-start":
				return this.template();
			case "regex":
				throw new Unsupported(line, "regular expression");
			case "keyword":
				if (tok.value === "true" || tok.value === "false") {
					this.i++;
					return { k: "lit", v: tok.value === "true", line };
				}
				if (tok.value === "null") {
					this.i++;
					return { k: "lit", v: null, line };
				}
				throw new Unsupported(line, tok.value === "function" ? "function expression" : tok.value === "new" ? "new" : tok.value);
			case "ident":
				if (this.isP("=>", 1)) {
					this.i += 2;
					return this.arrowBody(tok.value, line);
				}
				if (tok.value === "undefined") {
					this.i++;
					return { k: "lit", v: undefined, line };
				}
				if (tok.value === "eval" || tok.value === "Function" || tok.value === "require") throw new Unsupported(line, tok.value === "require" ? "require('x')" : tok.value);
				this.i++;
				return { k: "id", name: tok.value, line };
			case "punct":
				if (tok.value === "(") {
					// Arrow `() =>` / `(x) =>`, or a parenthesized expression.
					if (this.isP(")", 1) && this.isP("=>", 2)) {
						this.i += 3;
						return this.arrowBody(null, line);
					}
					if (this.peek(1)?.type === "ident" && this.isP(")", 2) && this.isP("=>", 3)) {
						const name = (this.peek(1) as Token).value;
						this.i += 4;
						return this.arrowBody(name, line);
					}
					this.i++;
					const e = this.expr();
					this.eat(")");
					return e;
				}
				if (tok.value === "{") return this.object();
				if (tok.value === "[") return this.array();
				throw new Unsupported(line, tok.value === "..." ? "spread" : `"${tok.value}"`);
			default:
				throw new Unsupported(line, tok.value.slice(0, 40));
		}
	}

	private arrowBody(param: string | null, line: number): Expr {
		if (this.isP("{")) throw new Unsupported(line, "arrow function with a block body");
		return { k: "arrow", param, body: this.expr(), line };
	}

	private object(): Expr {
		const line = this.line();
		this.eat("{");
		const entries: Array<{ key: string; value: Expr }> = [];
		while (!this.isP("}")) {
			const key = this.peek();
			if (!key) throw new Unsupported(line, "unterminated object literal");
			if (this.isP("...")) throw new Unsupported(key.line, "spread");
			if (this.isP("[")) throw new Unsupported(key.line, "computed object key");
			if (!(key.type === "ident" || key.type === "keyword" || key.type === "string" || key.type === "number" || key.type === "template-full")) {
				throw new Unsupported(key.line, "object key");
			}
			this.i++;
			if (this.isP(":")) {
				this.i++;
				entries.push({ key: key.value, value: this.expr() });
			} else if (key.type === "ident" && (this.isP(",") || this.isP("}"))) {
				entries.push({ key: key.value, value: { k: "id", name: key.value, line: key.line } });
			} else throw new Unsupported(key.line, "method or getter in an object literal");
			if (this.isP(",")) this.i++;
			else if (!this.isP("}")) throw new Unsupported(this.line(), "malformed object literal");
		}
		this.i++;
		return { k: "obj", entries, line };
	}

	private array(): Expr {
		const line = this.line();
		this.eat("[");
		const items: Expr[] = [];
		while (!this.isP("]")) {
			if (this.isP("...")) throw new Unsupported(this.line(), "spread");
			if (this.isP(",")) throw new Unsupported(this.line(), "array hole");
			items.push(this.expr());
			if (this.isP(",")) this.i++;
			else if (!this.isP("]")) throw new Unsupported(this.line(), "malformed array literal");
		}
		this.i++;
		return { k: "arr", items, line };
	}
}

// ---------------------------------------------------------------------------
// Values
// ---------------------------------------------------------------------------

type Section = { type: "CODE"; code: string } | { type: "SLOT"; propertyName: string; connected: CapturedInstance[] };

class Sections {
	constructor(
		readonly items: Section[],
		readonly slot?: { connected: CapturedInstance[] },
	) {}
}
class VInstance {
	constructor(readonly cap: CapturedInstance) {}
}
class VText {
	constructor(
		readonly name: string,
		readonly textContent: string,
	) {}
}
class VError {
	constructor(readonly message: string) {}
}
class VTemplateResult {
	constructor(
		readonly example: Sections,
		readonly metadata: VObject,
	) {}
}
class VArray {
	constructor(readonly items: Value[]) {}
}
class VObject {
	constructor(readonly entries: Map<string, Value>) {}
}
class VFn {
	constructor(
		readonly param: string | null,
		readonly body: Expr,
		readonly env: Env,
	) {}
}
class VFigma {}
class VNamespace {
	constructor(readonly path: "helpers" | "react") {}
}

type Value =
	| string
	| number
	| boolean
	| null
	| undefined
	| Sections
	| VInstance
	| VText
	| VError
	| VTemplateResult
	| VArray
	| VObject
	| VFn
	| VFigma
	| VNamespace;

class Env {
	private readonly vars = new Map<string, { value: Value; mutable: boolean }>();
	constructor(private readonly parent?: Env) {}
	declare(name: string, value: Value, mutable: boolean, line: number): void {
		if (this.vars.has(name)) throw new RenderError(`'${name}' is declared twice (line ${line}).`);
		this.vars.set(name, { value, mutable });
	}
	has(name: string): boolean {
		return this.vars.has(name) || (this.parent?.has(name) ?? false);
	}
	get(name: string, line: number): Value {
		const v = this.vars.get(name);
		if (v) return v.value;
		if (this.parent) return this.parent.get(name, line);
		throw new RenderError(`'${name}' is not defined (line ${line}).`);
	}
	set(name: string, value: Value, line: number): void {
		const v = this.vars.get(name);
		if (v) {
			if (!v.mutable) throw new RenderError(`Assignment to constant '${name}' (line ${line}).`);
			v.value = value;
			return;
		}
		if (this.parent) {
			this.parent.set(name, value, line);
			return;
		}
		throw new RenderError(`'${name}' is not defined (line ${line}).`);
	}
}

// ---------------------------------------------------------------------------
// Interpreter
// ---------------------------------------------------------------------------

interface SharedState {
	steps: number;
	/**
	 * Work charged when values are built, not when the result is walked:
	 * snippet pieces created and their text length. Arrays and sections hold
	 * references, so a few steps can otherwise build exponentially many pieces
	 * (`const a1 = [a0, a0]` …) or huge strings that are never exported.
	 */
	pieces: number;
	textBytes: number;
	approximations: Approximation[];
	imports: string[];
	notes: string[];
	unmapped: string[];
	unmappedCaptures: CapturedInstance[];
	ctx: RenderContext;
	/** Docs being rendered, for the cycle guard. */
	stack: string[];
}

function placeholder(language: string, text: string): string {
	const safe = commentText(text, 160);
	if (language === "jsx" || language === "tsx") return `{/* ${safe} */}`;
	if (language === "html" || language === "xml") return `<!-- ${safe} -->`;
	return `/* ${safe} */`;
}

function componentLabel(cap: CapturedInstance): string {
	return cap.main?.set?.name || cap.main?.name || cap.name;
}

function docKey(doc: CodeConnectDoc): string {
	return `${doc.file}\0${doc.url}\0${doc.id ?? ""}`;
}

class Interpreter {
	private exported: VObject | null = null;

	constructor(
		private readonly s: SharedState,
		private readonly root: CapturedInstance,
		private readonly depth: number,
	) {}

	private approx(kind: Approximation["kind"], note: string): void {
		if (!this.s.approximations.some((a) => a.kind === kind && a.note === note)) this.s.approximations.push({ kind, note });
	}

	private step(): void {
		if (++this.s.steps > LIMITS.renderSteps) throw new RenderError(`The template took more than ${LIMITS.renderSteps} evaluation steps.`);
	}

	private chargeText(bytes: number): void {
		this.s.textBytes += bytes;
		if (this.s.textBytes > LIMITS.renderBuiltBytes) {
			throw new RenderError(`The template builds more than ${LIMITS.renderBuiltBytes / (1024 * 1024)} MB of text.`);
		}
	}

	/** Every snippet piece created anywhere is charged here. */
	private charge(items: readonly Section[]): void {
		this.s.pieces += items.length;
		if (this.s.pieces > LIMITS.renderPieces) throw new RenderError(`The template builds more than ${LIMITS.renderPieces} snippet pieces.`);
		let bytes = 0;
		for (const it of items) if (it.type === "CODE") bytes += it.code.length;
		this.chargeText(bytes);
	}

	private emit(out: Section[], items: readonly Section[]): void {
		this.charge(items);
		for (const it of items) out.push(it);
	}

	/** A plain string the template computed: bounded like the output it may become. */
	private bounded(str: string): string {
		if (str.length > LIMITS.renderOutputBytes) throw new RenderError("A text value in the template is larger than 64 KB.");
		this.chargeText(str.length);
		return str;
	}

	run(program: Stmt[]): VObject {
		const env = new Env();
		this.exec(program, env, true);
		if (!this.exported) throw new RenderError("The template has no `export default { example: … }`.");
		return this.exported;
	}

	private exec(stmts: Stmt[], env: Env, top: boolean): void {
		for (const st of stmts) {
			this.step();
			switch (st.k) {
				case "figma":
					env.declare(st.name, new VFigma(), false, st.line);
					break;
				case "decl":
					env.declare(st.name, st.init ? this.eval(st.init, env) : undefined, true, st.line);
					break;
				case "assign":
					env.set(st.name, this.eval(st.value, env), st.line);
					break;
				case "if":
					if (truthy(this.eval(st.test, env))) this.exec(st.then, new Env(env), false);
					else if (st.else) this.exec(st.else, new Env(env), false);
					break;
				case "export": {
					if (!top) throw new Unsupported(st.line, "export inside a block");
					const v = this.eval(st.value, env);
					if (!(v instanceof VObject)) throw new RenderError("export default isn't an object.");
					this.exported = v;
					break;
				}
			}
		}
	}

	eval(e: Expr, env: Env): Value {
		this.step();
		switch (e.k) {
			case "lit":
				return e.v;
			case "id":
				// Templates may use the global `figma` without importing it.
				if (e.name === "figma" && !env.has("figma")) return new VFigma();
				return env.get(e.name, e.line);
			case "tpl":
				return e.tag ? this.tagged(e, env) : this.untagged(e, env);
			case "obj": {
				const m = new Map<string, Value>();
				for (const en of e.entries) m.set(en.key, this.eval(en.value, env));
				return new VObject(m);
			}
			case "arr":
				return new VArray(e.items.map((x) => this.eval(x, env)));
			case "member": {
				const obj = this.eval(e.obj, env);
				if (e.optional && (obj === undefined || obj === null)) return undefined;
				return this.member(obj, e.prop, e.line);
			}
			case "index": {
				const obj = this.eval(e.obj, env);
				if (obj instanceof VArray) return obj.items[e.index];
				if (obj instanceof Sections) {
					const it = obj.items[e.index];
					return it ? new Sections([it]) : undefined;
				}
				if (typeof obj === "string") return obj[e.index];
				throw new RenderError(`Can't index this value (line ${e.line}).`);
			}
			case "call":
				return this.call(e, env);
			case "arrow":
				return new VFn(e.param, e.body, env);
			case "cond":
				return truthy(this.eval(e.test, env)) ? this.eval(e.then, env) : this.eval(e.else, env);
			case "bin": {
				const l = this.eval(e.l, env);
				switch (e.op) {
					case "||":
						return truthy(l) ? l : this.eval(e.r, env);
					case "??":
						return l === undefined || l === null ? this.eval(e.r, env) : l;
					case "&&":
						return truthy(l) ? this.eval(e.r, env) : l;
					case "===":
						return l === this.eval(e.r, env);
					case "!==":
						return l !== this.eval(e.r, env);
					case "==": {
						const r = this.eval(e.r, env);
						return l === r || ((l === null || l === undefined) && (r === null || r === undefined));
					}
					case "!=": {
						const r = this.eval(e.r, env);
						return !(l === r || ((l === null || l === undefined) && (r === null || r === undefined)));
					}
					default:
						throw new Unsupported(e.line, `operator ${e.op}`);
				}
			}
			case "not":
				return !truthy(this.eval(e.e, env));
		}
	}

	private member(obj: Value, prop: string, line: number): Value {
		if (obj instanceof VFigma) {
			if (prop === "selectedInstance" || prop === "currentLayer") return new VInstance(this.root);
			if (prop === "helpers") return new VNamespace("helpers");
			if (prop === "batch") throw new Unsupported(line, "figma.batch (batch templates)");
			throw new Unsupported(line, `figma.${prop}`);
		}
		if (obj instanceof VNamespace) {
			if (obj.path === "helpers" && prop === "react") return new VNamespace("react");
			throw new Unsupported(line, `figma.helpers.${obj.path === "react" ? "react." : ""}${prop}`);
		}
		if (obj instanceof VInstance) {
			if (prop === "type") return "INSTANCE";
			if (prop === "name") return obj.cap.name;
			if (prop === "textContent") return undefined;
			throw new Unsupported(line, `instance.${prop}`);
		}
		if (obj instanceof VText) {
			if (prop === "type") return "TEXT";
			if (prop === "name") return obj.name;
			if (prop === "textContent") return obj.textContent;
			throw new Unsupported(line, `text.${prop}`);
		}
		if (obj instanceof VError) {
			if (prop === "type") return "ERROR";
			throw new RenderError(`Read .${prop} of a missing layer (line ${line}); guard it with type === 'INSTANCE'.`);
		}
		if (obj instanceof VTemplateResult) {
			if (prop === "example") return obj.example;
			if (prop === "metadata") return obj.metadata;
			throw new Unsupported(line, `.${prop} of a template result`);
		}
		if (obj instanceof VObject) return obj.entries.get(prop);
		if (obj instanceof VArray) {
			if (prop === "length") return obj.items.length;
			throw new Unsupported(line, `array.${prop}`);
		}
		if (obj instanceof Sections) {
			if (prop === "length") return obj.items.length;
			if (prop === "connectedInstances") return new VArray((obj.slot?.connected ?? []).map((c) => new VInstance(c)));
			throw new Unsupported(line, `.${prop} of a section list`);
		}
		if (typeof obj === "string") {
			if (prop === "length") return obj.length;
			throw new Unsupported(line, `string.${prop}`);
		}
		if (obj === undefined || obj === null) throw new RenderError(`Read .${prop} of ${obj === null ? "null" : "undefined"} (line ${line}).`);
		throw new Unsupported(line, `.${prop}`);
	}

	private call(e: Expr & { k: "call" }, env: Env): Value {
		const callee = e.callee;
		// Arrows are only callable by map / findConnectedInstances / findLayers. A direct call
		// would let `const f = (x) => f(x)` recurse until the JS stack, not the step limit, ends it.
		if (callee.k !== "member") throw new Unsupported(e.line, callee.k === "id" ? `call of ${callee.name}()` : "call");
		const obj = this.eval(callee.obj, env);
		if (callee.optional && (obj === undefined || obj === null)) return undefined;
		const args = e.args.map((a) => this.eval(a, env));
		return this.method(obj, callee.prop, args, e.line);
	}

	private apply(fn: VFn, args: Value[]): Value {
		const env = new Env(fn.env);
		if (fn.param) env.declare(fn.param, args[0], false, fn.body.line);
		return this.eval(fn.body, env);
	}

	private method(obj: Value, name: string, args: Value[], line: number): Value {
		if (obj instanceof VNamespace && obj.path === "react") {
			if (name === "renderProp") {
				if (typeof args[0] !== "string") throw new Unsupported(line, "renderProp with a computed name");
				const r = renderProp(args[0], args[1]);
				if (r instanceof Sections) this.charge(r.items);
				else if (typeof r === "string") this.bounded(r);
				return r;
			}
			if (name === "renderChildren") return renderChildren(args[0]);
			throw new Unsupported(line, `figma.helpers.react.${name}`);
		}
		if (obj instanceof VInstance) return this.instanceMethod(obj, name, args, line);
		if (obj instanceof VError) {
			if (name === "executeTemplate") return new VTemplateResult(new Sections([]), new VObject(new Map()));
			throw new RenderError(`Called ${name}() on a missing layer (line ${line}); guard it with type === 'INSTANCE'.`);
		}
		if (obj instanceof VArray || obj instanceof Sections) {
			if (name === "map") {
				const fn = args[0];
				if (!(fn instanceof VFn)) throw new Unsupported(line, ".map without an arrow function");
				const items: Value[] = obj instanceof VArray ? obj.items : obj.items.map((it) => new Sections([it]));
				return new VArray(items.map((it) => this.apply(fn, [it])));
			}
			throw new Unsupported(line, `.${name}()`);
		}
		if (typeof obj === "string") {
			if (name === "toLowerCase") return this.bounded(obj.toLowerCase());
			if (name === "toUpperCase") return this.bounded(obj.toUpperCase());
			if (name === "trim") return this.bounded(obj.trim());
			throw new Unsupported(line, `string.${name}()`);
		}
		if (obj === undefined || obj === null) throw new RenderError(`Called ${name}() on ${obj === null ? "null" : "undefined"} (line ${line}).`);
		throw new Unsupported(line, `.${name}()`);
	}

	private propValue(cap: CapturedInstance, p: unknown, line: number): { type: string; value: string | boolean } | undefined {
		if (typeof p !== "string") throw new Unsupported(line, "property name computed at runtime");
		// Own properties only: a name like "toString" or "constructor" must not
		// read Object.prototype (props are plain objects built from Figma data).
		const v = Object.prototype.hasOwnProperty.call(cap.props, p) ? cap.props[p] : undefined;
		if (!v) this.approx("missing-capture", `${componentLabel(cap)} has no captured value for '${p}'; the default was used.`);
		return v;
	}

	/** Candidates for find* on a capture: nested instances and slot children, optionally all levels. */
	private candidates(cap: CapturedInstance, traverse: boolean): CapturedInstance[] {
		const out: CapturedInstance[] = [];
		const queue: CapturedInstance[] = [...cap.nested, ...cap.slots.flatMap((s) => s.children)];
		for (let i = 0; i < queue.length && out.length < 2000; i++) {
			const c = queue[i];
			out.push(c);
			if (traverse) queue.push(...c.nested, ...c.slots.flatMap((s) => s.children));
		}
		return out;
	}

	private pathMatches(path: string[], want: Value): boolean {
		if (!(want instanceof VArray)) return true;
		const names = want.items.filter((x): x is string => typeof x === "string");
		let k = 0;
		for (const seg of path) if (k < names.length && seg === names[k]) k++;
		return k === names.length;
	}

	private selector(args: Value[], index: number): { path?: Value; traverse: boolean } {
		const o = args[index];
		if (!(o instanceof VObject)) return { traverse: false };
		return { path: o.entries.get("path"), traverse: o.entries.get("traverseInstances") === true };
	}

	private instanceMethod(inst: VInstance, name: string, args: Value[], line: number): Value {
		const cap = inst.cap;
		switch (name) {
			case "getString": {
				const v = this.propValue(cap, args[0], line);
				return v ? String(v.value) : "";
			}
			case "getBoolean": {
				const v = this.propValue(cap, args[0], line);
				let b = false;
				if (v) {
					if (typeof v.value === "boolean") b = v.value;
					else if (BOOLEAN_VALUES.has(norm(v.value))) b = isTruthyBooleanValue(v.value);
					else this.s.notes.push(`getBoolean('${String(args[0])}') read the non-boolean value '${v.value}'.`);
				}
				const map = args[1];
				if (map instanceof VObject) return map.entries.has(String(b)) ? map.entries.get(String(b)) : undefined;
				return b;
			}
			case "getEnum": {
				const v = this.propValue(cap, args[0], line);
				const map = args[1];
				if (!(map instanceof VObject)) throw new Unsupported(line, "getEnum without an object map");
				if (!v) return undefined;
				const key = String(v.value);
				return map.entries.has(key) ? map.entries.get(key) : undefined;
			}
			case "getPropertyValue": {
				const v = this.propValue(cap, args[0], line);
				return v ? v.value : new VError("no such property");
			}
			case "getInstanceSwap": {
				if (typeof args[0] !== "string") throw new Unsupported(line, "property name computed at runtime");
				const hit = cap.nested.find((n) => n.refs.mainComponent === args[0]);
				return hit ? new VInstance(hit) : undefined;
			}
			case "getSlot": {
				if (typeof args[0] !== "string") throw new Unsupported(line, "property name computed at runtime");
				const slot = cap.slots.find((s) => s.prop === args[0]) ?? cap.slots.find((s) => s.name === args[0]);
				const connected = slot?.children ?? [];
				return new Sections([{ type: "SLOT", propertyName: args[0], connected }], { connected });
			}
			case "findInstance": {
				if (typeof args[0] !== "string") throw new Unsupported(line, "layer name computed at runtime");
				const sel = this.selector(args, 1);
				const hit = this.candidates(cap, sel.traverse).find((c) => c.name === args[0] && this.pathMatches(c.path, sel.path));
				return hit ? new VInstance(hit) : new VError(`no layer named ${args[0]}`);
			}
			case "findText": {
				if (typeof args[0] !== "string") throw new Unsupported(line, "layer name computed at runtime");
				const sel = this.selector(args, 1);
				const pools = [cap, ...(sel.traverse ? this.candidates(cap, true) : [])];
				for (const c of pools) {
					const t = c.texts.find((x) => x.name === args[0] && this.pathMatches(x.path, sel.path));
					if (t) return new VText(t.name, t.characters);
				}
				return new VError(`no text layer named ${args[0]}`);
			}
			case "findConnectedInstance": {
				if (typeof args[0] !== "string") throw new Unsupported(line, "template id computed at runtime");
				const sel = this.selector(args, 1);
				const hit = this.candidates(cap, sel.traverse).find((c) => this.s.ctx.resolveDoc(c.main)?.id === args[0]);
				return hit ? new VInstance(hit) : null;
			}
			case "findConnectedInstances":
			case "findLayers": {
				const fn = args[0];
				if (!(fn instanceof VFn)) throw new Unsupported(line, `${name} without an arrow function`);
				const sel = this.selector(args, 1);
				const caps = this.candidates(cap, sel.traverse).filter((c) => this.pathMatches(c.path, sel.path));
				const items: Value[] =
					name === "findConnectedInstances"
						? caps.filter((c) => this.s.ctx.resolveDoc(c.main) !== null).map((c) => new VInstance(c))
						: [...caps.map((c) => new VInstance(c)), ...cap.texts.map((t) => new VText(t.name, t.characters))];
				return new VArray(items.filter((it) => truthy(this.apply(fn, [it]))));
			}
			case "hasCodeConnect":
				return this.s.ctx.resolveDoc(cap.main) !== null;
			case "codeConnectId":
				return this.s.ctx.resolveDoc(cap.main)?.id ?? null;
			case "executeTemplate":
				return this.executeTemplate(cap);
			default:
				throw new Unsupported(line, `instance.${name}()`);
		}
	}

	executeTemplate(cap: CapturedInstance): VTemplateResult {
		const empty = new VObject(new Map());
		const label = componentLabel(cap);
		const doc = this.s.ctx.resolveDoc(cap.main);
		if (!doc || doc.format !== "template" && doc.format !== "batch") {
			if (!doc) {
				this.approx("unconnected-nested", `${label} has no Code Connect; shown as a comment.`);
				if (!this.s.unmapped.includes(label)) this.s.unmapped.push(label);
				if (!this.s.unmappedCaptures.some((c) => c.id === cap.id)) this.s.unmappedCaptures.push(cap);
				return new VTemplateResult(new Sections([{ type: "CODE", code: placeholder(this.s.ctx.language, `Unmapped: ${label} — no Code Connect`) }]), empty);
			}
			this.approx("nested-content", `${label} uses a ${doc.format} Code Connect file, which can't be rendered statically.`);
			return new VTemplateResult(new Sections([{ type: "CODE", code: placeholder(this.s.ctx.language, `${label}: not rendered statically`) }]), empty);
		}
		const key = docKey(doc);
		if (this.depth + 1 > LIMITS.renderNesting || this.s.stack.includes(key)) {
			this.approx("nested-content", `${label} is nested too deeply (or recursively) to render.`);
			return new VTemplateResult(new Sections([{ type: "CODE", code: placeholder(this.s.ctx.language, `${label}: nested too deeply`) }]), empty);
		}
		const child = renderInner(doc, cap, this.s, this.depth + 1);
		if (child.status !== "rendered" || child.code === undefined) {
			this.approx("nested-content", `The Code Connect template for ${label} couldn't be rendered statically.`);
			return new VTemplateResult(new Sections([{ type: "CODE", code: placeholder(this.s.ctx.language, `${label}: not rendered statically`) }]), empty);
		}
		return new VTemplateResult(new Sections([{ type: "CODE", code: child.code }]), child.metadata ?? empty);
	}

	private interpolate(out: Section[], v: Value, line: number): void {
		if (typeof v === "string") this.emit(out, [{ type: "CODE", code: v }]);
		else if (typeof v === "number") this.emit(out, [{ type: "CODE", code: String(v) }]);
		else if (v instanceof Sections) this.emit(out, v.items);
		else if (v instanceof VArray) {
			for (const it of v.items) {
				// Arrays nest by reference; each item visited costs a step.
				this.step();
				this.interpolate(out, it, line);
			}
		} else if (v instanceof VInstance) this.emit(out, this.executeTemplate(v.cap).example.items);
		else if (v instanceof VTemplateResult) this.emit(out, v.example.items);
		else if (v instanceof VText) this.emit(out, [{ type: "CODE", code: v.textContent }]);
		else if (v instanceof VError) this.approx("missing-capture", `A missing layer was interpolated (line ${line}).`);
		else if (v === undefined || v === null || v === false) this.approx("raw-interpolation", `A raw ${v === false ? "false" : String(v)} was interpolated (line ${line}); rendered as nothing.`);
		else if (v === true) {
			this.approx("raw-interpolation", `A raw true was interpolated (line ${line}).`);
			this.emit(out, [{ type: "CODE", code: "true" }]);
		} else throw new Unsupported(line, "interpolating an object");
	}

	private tagged(e: Expr & { k: "tpl" }, env: Env): Sections {
		// The tag must be the figma module itself, not a local object with a `code` method.
		if (e.tagObj && !(this.eval(e.tagObj, env) instanceof VFigma)) throw new Unsupported(e.line, "tagged template other than figma.code/tsx/html/swift/kotlin");
		const out: Section[] = [];
		e.quasis.forEach((q, i) => {
			if (q) this.emit(out, [{ type: "CODE", code: q }]);
			if (i < e.exprs.length) this.interpolate(out, this.eval(e.exprs[i], env), e.line);
		});
		return new Sections(out);
	}

	private untagged(e: Expr & { k: "tpl" }, env: Env): string {
		let s = "";
		e.quasis.forEach((q, i) => {
			s += q;
			if (i < e.exprs.length) {
				const v = this.eval(e.exprs[i], env);
				if (typeof v === "string" || typeof v === "number" || typeof v === "boolean" || v === undefined || v === null) s += String(v);
				else if (v instanceof Sections) s += this.flatten(v);
				else throw new Unsupported(e.line, "interpolating an object in a plain template literal");
				// Doubling a string per step would otherwise build gigabytes cheaply.
				if (s.length > LIMITS.renderOutputBytes) throw new RenderError("A text value in the template is larger than 64 KB.");
			}
		});
		return this.bounded(s);
	}

	flatten(v: Sections): string {
		let out = "";
		for (const it of v.items) {
			this.step();
			if (it.type === "CODE") out += it.code;
			else if (this.s.ctx.expandSlots && it.connected.length) {
				this.approx("expanded-slot", `Slot ${it.propertyName} is shown with its current contents; Dev Mode shows a slot reference.`);
				out += it.connected.map((c) => this.flatten(this.executeTemplate(c).example)).join("\n");
			} else {
				this.approx("slot-placeholder", `Slot ${it.propertyName} is shown as a placeholder; Dev Mode shows a slot reference here.`);
				out += placeholder(this.s.ctx.language, `Slot: ${it.propertyName}`);
			}
			if (out.length > LIMITS.renderOutputBytes) throw new RenderError("The rendered snippet is larger than 64 KB.");
		}
		return out;
	}
}

function truthy(v: Value): boolean {
	return !(v === undefined || v === null || v === false || v === 0 || v === "" || (typeof v === "number" && Number.isNaN(v)));
}

/** figma.helpers.react.renderProp with the CLI helper's semantics. */
function renderProp(name: string, prop: Value): Value {
	if (prop instanceof Sections) {
		// A JSX placeholder ({/* Unmapped: … */}) is a child expression. Wrapped as a prop it would read
		// icon={{/* … */}}, an empty object literal, and icon={/* … */} isn't valid JSX either.
		const only = prop.items.length === 1 ? prop.items[0] : null;
		const comment = only && only.type === "CODE" ? /^\{(\/\*[\s\S]*\*\/)\}$/.exec(only.code) : null;
		if (comment) return new Sections([{ type: "CODE", code: ` ${name}={${comment[1]} undefined}` }]);
		if (prop.items.length > 1) return new Sections([{ type: "CODE", code: ` ${name}={<>` }, ...prop.items, { type: "CODE", code: "</>}" }]);
		return new Sections([{ type: "CODE", code: ` ${name}={` }, ...prop.items, { type: "CODE", code: "}" }]);
	}
	if (typeof prop === "boolean") return prop ? ` ${name}` : "";
	if (typeof prop === "string") {
		const str = prop.split("\n").join("\\n").split('"').join('\\"');
		return str === "" ? "" : ` ${name}="${str}"`;
	}
	if (typeof prop === "number") return ` ${name}={${prop}}`;
	return "";
}

function renderChildren(prop: Value): Value {
	if (prop instanceof Sections) return prop;
	if (typeof prop === "string" || typeof prop === "number" || typeof prop === "boolean") return prop;
	return "";
}

// ---------------------------------------------------------------------------
// Entry points
// ---------------------------------------------------------------------------

interface InnerResult {
	status: "rendered" | "unsupported" | "error";
	code?: string;
	metadata?: VObject;
	unsupportedAt?: { line: number; construct: string };
	error?: string;
}

// The map tool renders one template for many instances; parse each source once.
// Small and bounded: at most 64 sources of at most 64 KB each are kept.
const parsedCache = new Map<string, Stmt[] | Unsupported>();
const PARSE_CACHE_ENTRIES = 64;
const PARSE_CACHE_SOURCE_BYTES = 64 * 1024;

function remember(src: string, value: Stmt[] | Unsupported): void {
	if (src.length > PARSE_CACHE_SOURCE_BYTES) return;
	if (parsedCache.size >= PARSE_CACHE_ENTRIES) {
		const oldest = parsedCache.keys().next().value;
		if (oldest !== undefined) parsedCache.delete(oldest);
	}
	parsedCache.set(src, value);
}

function parseTemplate(src: string): Stmt[] {
	const hit = parsedCache.get(src);
	if (hit instanceof Unsupported) throw hit;
	if (hit) return hit;
	const { tokens, error } = tokenize(src);
	if (error) throw new RenderError(`Syntax error on line ${error.line}: ${error.message}`);
	let program: Stmt[];
	try {
		program = new Parser(tokens).program();
	} catch (e) {
		if (e instanceof Unsupported) remember(src, e);
		throw e;
	}
	remember(src, program);
	return program;
}

function renderInner(doc: CodeConnectDoc, cap: CapturedInstance, s: SharedState, depth: number): InnerResult {
	const src = doc.template;
	if (src === undefined) return { status: "unsupported", unsupportedAt: { line: 1, construct: "no template source" } };
	if (src.length > LIMITS.renderTemplateBytes) return { status: "error", error: "The template is larger than 256 KB." };
	const key = docKey(doc);
	s.stack.push(key);
	try {
		const program = parseTemplate(src);
		const interp = new Interpreter(s, cap, depth);
		const exported = interp.run(program);
		const example = exported.entries.get("example");
		let code: string;
		if (example instanceof Sections) code = interp.flatten(example);
		else if (typeof example === "string") code = example;
		else throw new RenderError("example isn't a figma.code template.");
		if (code.length > LIMITS.renderOutputBytes) throw new RenderError("The rendered snippet is larger than 64 KB.");
		const imports = exported.entries.get("imports");
		const list = imports instanceof VArray ? imports.items.filter((x): x is string => typeof x === "string") : doc.imports;
		for (const i of list) if (!s.imports.includes(i)) s.imports.push(i);
		const metadata = exported.entries.get("metadata");
		return { status: "rendered", code, ...(metadata instanceof VObject ? { metadata } : {}) };
	} catch (e) {
		if (e instanceof Unsupported) return { status: "unsupported", unsupportedAt: { line: e.line, construct: e.construct } };
		if (e instanceof RenderError) return { status: "error", error: e.message };
		// Deeply nested expressions can still exhaust the stack; report it instead of failing the tool.
		if (e instanceof RangeError) {
			return {
				status: "error",
				error: /call stack/i.test(e.message) ? "The template is nested too deeply to render." : "The template is too large to render.",
			};
		}
		// One bad template must degrade its own instance, never fail the whole call.
		return { status: "error", error: "The template could not be rendered." };
	} finally {
		s.stack.pop();
	}
}

/**
 * Render a template doc against one captured instance. Never runs template
 * code: anything outside the supported subset returns `unsupported`.
 */
export function renderTemplate(doc: CodeConnectDoc, instance: CapturedInstance, ctx: RenderContext): RenderResult {
	const s: SharedState = {
		steps: 0,
		pieces: 0,
		textBytes: 0,
		approximations: [],
		imports: [],
		notes: [],
		unmapped: [],
		unmappedCaptures: [],
		ctx,
		stack: [],
	};
	if (doc.format !== "template" && doc.format !== "batch") {
		return {
			status: "unsupported",
			imports: [...doc.imports],
			notes: [`${doc.format} Code Connect files aren't rendered statically.`],
			approximations: [],
			unsupportedAt: { line: doc.line, construct: `${doc.format} file` },
			unmapped: [],
			unmappedCaptures: [],
		};
	}
	const r = renderInner(doc, instance, s, ctx.depth ?? 0);
	const result: RenderResult = {
		status: r.status,
		imports: s.imports,
		notes: s.notes,
		approximations: r.status === "rendered" ? s.approximations : [],
		unmapped: r.status === "rendered" ? s.unmapped : [],
		unmappedCaptures: r.status === "rendered" ? s.unmappedCaptures : [],
	};
	if (r.code !== undefined) result.code = r.code;
	if (r.unsupportedAt) result.unsupportedAt = r.unsupportedAt;
	if (r.error) result.notes.push(r.error);
	return result;
}

// ---------------------------------------------------------------------------
// Virtual instances (generate self-check, preview fallbacks)
// ---------------------------------------------------------------------------

/**
 * A captured-instance view of a component context: default property values
 * (VARIANT values from the default variant unless overridden), nested
 * instances, texts and slots from the sampled descendants.
 */
export function virtualInstanceFromContext(ctx: FigmaComponentContext, variantValues: Record<string, string> = {}): CapturedInstance {
	const props: CapturedInstance["props"] = {};
	for (const p of ctx.properties) {
		if (p.via) continue;
		let value: string | boolean = p.defaultValue;
		if (p.type === "VARIANT") value = variantValues[p.base] ?? ctx.defaultVariant?.values[p.name] ?? ctx.defaultVariant?.values[p.base] ?? p.defaultValue;
		props[p.base] = { type: p.type, value };
	}
	const nested: CapturedInstance[] = [];
	const texts: CapturedInstance["texts"] = [];
	const slots: CapturedInstance["slots"] = [];
	ctx.descendants.forEach((d, i) => {
		if (d.type === "INSTANCE") {
			const np: CapturedInstance["props"] = {};
			for (const ep of d.exposedProps ?? []) np[ep.base] = { type: ep.type, value: ep.defaultValue };
			const mc = d.mainComponent;
			nested.push({
				id: `virtual:${i}`,
				name: d.name,
				path: d.path,
				visible: true,
				kind: "instance",
				main: mc ? { id: mc.id, name: mc.name, key: mc.key, remote: mc.remote, set: mc.setId ? { id: mc.setId, name: mc.setName ?? "", key: mc.setKey ?? "" } : null } : null,
				props: np,
				refs: { ...(d.boundTo ?? {}) },
				nested: [],
				texts: [],
				slots: [],
			});
		} else if (d.type === "TEXT") texts.push({ name: d.name, path: d.path, characters: d.characters ?? "" });
		else if (d.type === "SLOT") slots.push({ name: d.name, prop: d.boundTo?.slotContentId ?? d.name, children: [] });
	});
	return {
		id: ctx.nodeId,
		name: ctx.name,
		path: [],
		visible: true,
		kind: "component",
		main: { id: ctx.defaultVariant?.id ?? ctx.nodeId, name: ctx.defaultVariant?.name ?? ctx.name, key: ctx.key, remote: ctx.remote, set: ctx.type === "COMPONENT_SET" ? { id: ctx.nodeId, name: ctx.name, key: ctx.key } : null },
		props,
		refs: {},
		nested,
		texts,
		slots,
	};
}
