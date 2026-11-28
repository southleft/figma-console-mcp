/**
 * Recording fake CaptureSession for capture-viewport and action tests (not a test file).
 * evaluate() routes by the page function name inside the assembled source.
 */
import type {
	CaptureSession,
	CaptureStats,
	CascadeHintRequest,
	CascadeHints,
	DomSnapshotOptions,
	DomSnapshotSummary,
	EvaluateOptions,
	InputEvent,
	LoadOptions,
	LoadResult,
	LoadTarget,
	ViewportEmulation,
} from "../../src/core/html-import/types";

// biome-ignore lint/suspicious/noExplicitAny: page results are untyped JSON.
type Any = any;

export type EvalRoute = (
	args: Any,
	expression: string,
	o: EvaluateOptions,
) => unknown;

/** The decoded argument object of an assembled source. */
export function sourceArgs(expression: string): Any {
	const m = /JSON\.parse\(("(?:[^"\\]|\\.)*")\)\);\n\}\)\(\)$/.exec(expression);
	return m ? JSON.parse(JSON.parse(m[1] as string)) : null;
}

/** The page function an assembled source runs (its main function's name). */
export function sourceName(expression: string): string {
	const m = /return \((?:async )?function (\w+)\(/.exec(expression);
	return m ? (m[1] as string) : "";
}

export class FakeSession implements CaptureSession {
	readonly browserVersion = "Chrome/158.0.8127.88";
	readonly log: string[] = [];
	readonly evaluations: Array<{ name: string; args: Any; o: EvaluateOptions }> =
		[];
	readonly dispatched: InputEvent[] = [];
	readonly routes: Record<string, EvalRoute> = {};
	emulated: ViewportEmulation[] = [];
	loads: Array<{ target: LoadTarget; o: LoadOptions }> = [];
	snapshotOptions: Array<DomSnapshotOptions | undefined> = [];
	navigations = 0;
	snapshot: DomSnapshotSummary | null = null;
	idleCalls: Array<{ quietMs: number; maxMs: number; maxInflight: number }> =
		[];

	async emulate(v: ViewportEmulation): Promise<void> {
		this.log.push("emulate");
		this.emulated.push(v);
	}

	async load(target: LoadTarget, o: LoadOptions): Promise<LoadResult> {
		this.log.push("load");
		this.loads.push({ target, o });
		return {
			finalUrl: "https://example.com/",
			status: 200,
			title: "T",
			domContentLoaded: true,
			loadFired: true,
			timedOut: false,
		};
	}

	async evaluate<T = unknown>(
		expression: string,
		o: EvaluateOptions,
	): Promise<T> {
		const name = sourceName(expression);
		const args = sourceArgs(expression);
		this.log.push(name || "evaluate");
		this.evaluations.push({ name, args, o });
		const route = this.routes[name];
		return (route ? route(args, expression, o) : null) as T;
	}

	async evaluateInUtility<T = unknown>(): Promise<T> {
		return null as T;
	}

	async waitForNetworkIdle(o: {
		quietMs: number;
		maxMs: number;
		maxInflight: number;
	}): Promise<boolean> {
		this.log.push("idle");
		this.idleCalls.push(o);
		return true;
	}

	async dispatch(input: InputEvent): Promise<void> {
		this.log.push(`dispatch:${input.type}`);
		this.dispatched.push(input);
	}

	async getResource(): Promise<null> {
		return null;
	}

	async domSnapshot(
		o?: DomSnapshotOptions,
	): Promise<DomSnapshotSummary | null> {
		this.log.push("snapshot");
		this.snapshotOptions.push(o);
		return this.snapshot;
	}

	/** cascadeAvailable() answer. */
	cascadeOk = true;
	/** cascadeHints() answer, and the requests it was given. */
	cascadeResult: CascadeHints = { hints: new Map(), partial: false };
	cascadeRequests: CascadeHintRequest[][] = [];
	sheets: Array<{ href: string; text: string }> = [];

	async cascadeAvailable(): Promise<boolean> {
		this.log.push("cascadeAvailable");
		return this.cascadeOk;
	}

	async cascadeHints(reqs: CascadeHintRequest[]): Promise<CascadeHints> {
		this.log.push("cascadeHints");
		this.cascadeRequests.push(reqs);
		return this.cascadeResult;
	}

	async crossOriginSheets(): Promise<Array<{ href: string; text: string }>> {
		this.log.push("crossOriginSheets");
		return this.sheets;
	}

	async screenshot(): Promise<Uint8Array> {
		return new Uint8Array();
	}

	stats(): CaptureStats {
		return {
			requests: 0,
			blocked: 0,
			blockedExamples: [],
			childTargets: 0,
			navigations: this.navigations,
		};
	}

	async close(): Promise<void> {
		this.log.push("close");
	}
}
