/**
 * Runs in-page sources against jsdom stand-in pages in a child Node process (not a test file).
 * jsdom 29's ESM-only dependencies can't load under this repo's CommonJS jest, so jest assembles
 * the sources and jsdom-runner.mjs executes them (the same approach tests/svg uses).
 */
import { execFileSync } from "node:child_process";
import * as path from "node:path";

export interface PageStep {
	/** run: the page's own realm (main world); isolated: a separate realm on the same DOM; eval: setup/inspection. */
	kind: "run" | "isolated" | "eval";
	code: string;
}

export interface PageTask {
	name: string;
	html: string;
	url?: string;
	innerWidth?: number;
	innerHeight?: number;
	steps: PageStep[];
}

export interface StepResult {
	ok: boolean;
	// biome-ignore lint/suspicious/noExplicitAny: JSON results of page scripts.
	value?: any;
	name?: string;
	message?: string;
}

const RUNNER = path.join(__dirname, "jsdom-runner.mjs");

export function runPages(tasks: PageTask[]): Record<string, StepResult[]> {
	const names = new Set<string>();
	for (const t of tasks) {
		if (names.has(t.name)) throw new Error(`duplicate page task ${t.name}`);
		names.add(t.name);
	}
	const out = execFileSync(process.execPath, [RUNNER], {
		input: JSON.stringify({ tasks }),
		maxBuffer: 128 * 1024 * 1024,
		timeout: 120_000,
		encoding: "utf8",
	});
	return (JSON.parse(out) as { results: Record<string, StepResult[]> }).results;
}

export const run = (code: string): PageStep => ({ kind: "run", code });
export const isolated = (code: string): PageStep => ({
	kind: "isolated",
	code,
});
export const evaluate = (code: string): PageStep => ({ kind: "eval", code });

/** The value of a step that must have succeeded. */
// biome-ignore lint/suspicious/noExplicitAny: JSON results of page scripts.
export function ok(r: StepResult | undefined): any {
	if (!r) throw new Error("missing step result");
	if (!r.ok) throw new Error(`page step failed: ${r.name}: ${r.message}`);
	return r.value;
}
