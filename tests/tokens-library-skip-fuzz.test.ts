/**
 * The skip rule (library-variables.ts) models which mode each format writes
 * and references. This checks the model against the formatters themselves on
 * generated documents: skipping unresolvable library values must not leave
 * any reference to a token the output doesn't define, beyond the references
 * the same document has with those values resolved (other, older causes).
 */
import { documentForFormat, format } from "../src/core/tokens";

function rng(seed: number) {
	return () => {
		seed = (seed * 1664525 + 1013904223) % 4294967296;
		return seed / 4294967296;
	};
}

const MODES = ["Light", "Dark", "Default", "Brand"];
const OPAQUE = "{__library:VariableID:gone/1:1}";

function generate(seed: number, opaque: boolean) {
	const r = rng(seed);
	const pick = <T,>(xs: T[]) => xs[Math.floor(r() * xs.length)];
	// Some documents have no Light/Default mode at all, and each set lists its
	// modes in its own order: that's where formats' primary modes differ.
	const pool = r() < 0.5 ? MODES : ["Dark", "Brand", "Night"];
	const sets = Array.from({ length: 2 + Math.floor(r() * 2) }, (_, si) => {
		const modes = pool.filter(() => r() < 0.6).sort(() => r() - 0.5);
		return { name: `s${si}`, modes: modes.length ? modes : [pool[0]], tokens: [] as any[] };
	});
	const all: Array<{ set: string; path: string }> = [];
	for (const set of sets) for (let i = 0; i < 4; i++) all.push({ set: set.name, path: `${set.name}t${i}` });
	for (const set of sets) {
		for (let i = 0; i < 4; i++) {
			const values: Record<string, any> = {};
			for (const m of set.modes) {
				// Some tokens have no value in some modes (never none at all).
				if (Object.keys(values).length > 0 && r() < 0.2) continue;
				const roll = r();
				const target = pick(all);
				const ref = `{${target.set}.${target.path}}`;
				if (roll < 0.25) values[m] = { literal: "#112233" };
				else if (roll < 0.45) values[m] = opaque ? { reference: OPAQUE } : { literal: "#445566" };
				else if (roll < 0.8) values[m] = { reference: ref };
				else {
					const part = () => (r() < 0.4 ? { reference: ref } : r() < 0.5 && opaque ? { reference: OPAQUE } : { literal: "#778899" });
					const color = part();
					// As the converter writes them: a resolved color unless a part
					// points at a library variable it couldn't read.
					const withLiteral = !("reference" in color && color.reference === OPAQUE);
					values[m] = { ...(withLiteral ? { literal: "#AABBCC80" } : {}), composed: { color, opacity: { literal: 50 } } };
				}
			}
			set.tokens.push({ path: [`${set.name}t${i}`], type: "color", values });
		}
	}
	return { sets } as any;
}

const css = (out: string) => {
	const defined = new Set([...out.matchAll(/^\s*(--[A-Za-z0-9_-]+)\s*:/gm)].map((m) => m[1]));
	return [...out.matchAll(/var\((--[A-Za-z0-9_-]+)/g)].map((m) => m[1]).filter((u) => !defined.has(u));
};
const scss = (out: string) => {
	const defined = new Set([...out.matchAll(/^\s*(\$[A-Za-z0-9_-]+)\s*:/gm)].map((m) => m[1]));
	return [...out.matchAll(/(?<![\w-])(\$[A-Za-z0-9_-]+)(?![\w-]*\s*:)/g)].map((m) => m[1]).filter((u) => !defined.has(u));
};
const sd = (out: string) => {
	const tree = JSON.parse(out);
	const has = (path: string) => path.split(".").reduce((n: any, k) => (n && typeof n === "object" ? n[k] : undefined), tree) !== undefined;
	return [...out.matchAll(/"\{([^}"]+)\}"/g)].map((m) => m[1]).filter((p) => !has(p));
};

const CASES: Array<{ format: string; opts: any; dangling: (s: string) => string[] }> = [
	{ format: "css-vars", opts: {}, dangling: css },
	{ format: "tailwind-v4", opts: {}, dangling: css },
	{ format: "css-vars", opts: { splitByMode: true }, dangling: css },
	{ format: "scss", opts: {}, dangling: scss },
	{ format: "scss", opts: { splitByMode: true }, dangling: scss },
	{ format: "style-dictionary-v3", opts: {}, dangling: sd },
	{ format: "style-dictionary-v3", opts: { splitByMode: true }, dangling: sd },
	{ format: "style-dictionary-v3", opts: { splitByCollection: true }, dangling: sd },
];

describe("library skips match what each format writes", () => {
	for (const c of CASES) {
		it(`${c.format} ${JSON.stringify(c.opts)}: no new dangling references across 1000 documents`, () => {
			for (let seed = 1; seed <= 1000; seed++) {
				const files = (opaque: boolean) =>
					format(documentForFormat(generate(seed, opaque), c.format, c.opts).doc, { target: { format: c.format as any, ...c.opts } }).files;
				const real = files(true);
				const base = files(false);
				for (let i = 0; i < real.length; i++) {
					const before = new Set(base[i] ? c.dangling(base[i].content) : []);
					const added = c.dangling(real[i].content).filter((d) => !before.has(d));
					if (added.length) throw new Error(`seed ${seed}, ${real[i].path}: references ${added.join(", ")} that the output doesn't define`);
				}
			}
		});
	}
});

describe("skipped-value counts match what the format leaves out", () => {
	// Style Dictionary writes one value per token per file, so a skipped
	// value is a token missing from the file that the resolved document has.
	const tokensIn = (content: string) => {
		const out: string[] = [];
		const walk = (n: any, path: string[]) => {
			if (n && typeof n === "object" && "value" in n) out.push(path.join("."));
			else if (n && typeof n === "object") for (const [k, v] of Object.entries(n)) walk(v, [...path, k]);
		};
		walk(JSON.parse(content), []);
		return out;
	};
	for (const opts of [{}, { splitByMode: true }, { splitByCollection: true }]) {
		it(`style-dictionary-v3 ${JSON.stringify(opts)}`, () => {
			for (let seed = 1; seed <= 1000; seed++) {
				const run = (opaque: boolean) => {
					const r = documentForFormat(generate(seed, opaque), "style-dictionary-v3", opts);
					return { unresolved: r.unresolved, files: format(r.doc, { target: { format: "style-dictionary-v3", ...opts } }).files };
				};
				const real = run(true);
				const base = run(false);
				let missing = 0;
				for (let i = 0; i < base.files.length; i++) {
					const have = new Set(real.files[i] ? tokensIn(real.files[i].content) : []);
					missing += tokensIn(base.files[i].content).filter((t) => !have.has(t)).length;
				}
				if (real.unresolved !== missing) throw new Error(`seed ${seed}: counted ${real.unresolved} skipped values, the output leaves out ${missing}`);
			}
		});
	}
});

