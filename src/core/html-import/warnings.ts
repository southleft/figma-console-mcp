/**
 * WarningCollector: result warnings deduped by code (spec §2.4: ≤ 40 entries, ≤ 3 examples each).
 *
 * Every stage reports through one collector so a page that triggers the same issue 2,000 times
 * produces one entry with a count, and the result stays small. Examples are truncated because they
 * are often page-derived (layer names, paths) and the result has a ~20 KB budget.
 */

import type { Warning } from "./types.js";

const EXAMPLES_PER_CODE = 3;
const EXAMPLE_MAX_CHARS = 80;
const MESSAGE_MAX_CHARS = 300;
const CODES_MAX = 100;
export const WARNINGS_IN_RESULT_MAX = 40;

function clip(text: string, max: number): string {
	return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

export class WarningCollector {
	private readonly entries = new Map<string, Warning>();

	/**
	 * Records one occurrence (or `count`) of `code`. The first message for a code wins; later
	 * calls only add to the count and to the examples.
	 */
	add(
		code: string,
		message: string,
		opts?: { example?: string; count?: number },
	): void {
		const count = Math.max(1, Math.floor(opts?.count ?? 1));
		let entry = this.entries.get(code);
		if (!entry) {
			// Codes come from our own code, so this cap only guards against a runaway loop.
			if (this.entries.size >= CODES_MAX) return;
			entry = { code, message: clip(message, MESSAGE_MAX_CHARS), count: 0 };
			this.entries.set(code, entry);
		}
		entry.count += count;
		const example = opts?.example;
		if (example !== undefined && example !== "") {
			const clipped = clip(example, EXAMPLE_MAX_CHARS);
			const examples = entry.examples ?? [];
			if (examples.length < EXAMPLES_PER_CODE && !examples.includes(clipped)) {
				examples.push(clipped);
				entry.examples = examples;
			}
		}
	}

	has(code: string): boolean {
		return this.entries.has(code);
	}

	count(code: string): number {
		return this.entries.get(code)?.count ?? 0;
	}

	get size(): number {
		return this.entries.size;
	}

	/** Copies, in first-seen order, capped for the result. */
	list(max: number = WARNINGS_IN_RESULT_MAX): Warning[] {
		return [...this.entries.values()].slice(0, max).map((w) => {
			const copy: Warning = {
				code: w.code,
				message: w.message,
				count: w.count,
			};
			if (w.examples) copy.examples = [...w.examples];
			return copy;
		});
	}
}
