/**
 * Handler-level harness for the Local-only CLI tools (preview, publish,
 * unpublish): a mock server that captures handlers, the fake Plugin API behind
 * a connector (for lint and instance captures), the real fs port, the real
 * process port (recording spawns) and the fake CLI installed in a temp copy of
 * a fixture repo.
 */

import * as path from "node:path";
import { registerCodeConnectCliTools } from "../../src/core/codeconnect-cli-tools";
import { clearCliStateForTesting, killRunningCliChildren } from "../../src/core/codeconnect/cli";
import { clearCliTrustForTesting } from "../../src/core/codeconnect/cli-trust";
import type { CodeConnectCliToolDeps } from "../../src/core/codeconnect/cli-workspace";
import type { CcFigmaApi } from "../../src/core/codeconnect/figma-context";
import { createNodeFsPort } from "../../src/core/codeconnect/fs-port";
import { clearIndexCacheForTesting } from "../../src/core/codeconnect/index-cache";
import { clearPlanStateForTesting } from "../../src/core/codeconnect/plan";
import { clearLibraryCacheForTesting } from "../../src/core/codeconnect/resolve-library";
import { hostileServerEnv, installFakeCli, recordingExec, type Spawned, TOKEN } from "./cli-helpers";
import { type FakeFigmaOptions, fakeConnector, makeFigma } from "./fake-figma";
import { acmeDocument } from "./figma-doc";
import { copyFixture } from "./helpers";

// biome-ignore lint/suspicious/noExplicitAny: results are read as loose JSON in assertions
export type Json = any;
type Handler = (args: Record<string, unknown>, ctx?: unknown) => Promise<Json>;

export const body = (r: Json): Json => JSON.parse(r.content[0].text);

export const CAPS_KEY = "io.modelcontextprotocol/clientCapabilities";

/** A request from a client that can show forms (elicitation). */
export function formCtx(responses?: Record<string, unknown>, extra: Record<string, unknown> = {}) {
	return { mcpReq: { envelope: { [CAPS_KEY]: { elicitation: { form: {} }, ...extra } }, ...(responses ? { inputResponses: responses } : {}) } };
}

/** The inputResponses that accept (or decline) the one question an input_required result asks. */
export function answer(result: Json, action: "accept" | "decline" = "accept", confirm = true): Record<string, unknown> {
	const key = Object.keys(result.inputRequests)[0];
	return { [key]: { action, ...(action === "accept" ? { content: { confirm } } : {}) } };
}

export function resetCliToolState(): void {
	killRunningCliChildren();
	clearCliStateForTesting();
	clearCliTrustForTesting();
	clearPlanStateForTesting();
	clearIndexCacheForTesting();
	clearLibraryCacheForTesting();
}

export interface HarnessOptions {
	fixture?: string;
	version?: string;
	scenario?: string;
	doc?: FakeFigmaOptions;
	/** null = FIGMA_ACCESS_TOKEN unset. */
	token?: string | null;
	bridge?: boolean;
	api?: CcFigmaApi;
	installCli?: boolean;
}

export interface Harness {
	root: string;
	pkg: string;
	spawns: Spawned[];
	tools: Record<string, Handler>;
	deps: CodeConnectCliToolDeps;
	connectorCalls: number;
	setToken(t: string | null): void;
	preview(a: Record<string, unknown>, ctx?: unknown): Promise<Json>;
	publish(a: Record<string, unknown>, ctx?: unknown): Promise<Json>;
	unpublish(a: Record<string, unknown>, ctx?: unknown): Promise<Json>;
}

export async function cliHarness(o: HarnessOptions = {}): Promise<Harness> {
	const root = copyFixture(o.fixture ?? "repo-react");
	const pkg = o.installCli === false ? "" : installFakeCli(root, { ...(o.version ? { version: o.version } : {}), ...(o.scenario ? { scenario: o.scenario } : {}) });
	const home = path.dirname(path.dirname(root));
	const { exec, spawns } = await recordingExec({ homedir: home });
	const { figma } = makeFigma(o.doc ?? acmeDocument());
	const connector = fakeConnector(figma);
	let token: string | null = o.token === undefined ? TOKEN : o.token;
	const tools: Record<string, Handler> = {};
	const server = {
		registerTool: (name: string, _cfg: unknown, h: Handler) => {
			tools[name] = h;
		},
	};
	const deps: CodeConnectCliToolDeps = {
		isRemoteMode: false,
		...(o.bridge === false ? {} : { getDesktopConnector: async () => connector }),
		...(o.api ? { getFigmaAPI: async () => o.api as CcFigmaApi } : {}),
		ports: { fs: createNodeFsPort, exec: async () => exec },
		getToken: () => token ?? undefined,
		serverEnv: () => hostileServerEnv({ HOME: home }),
		envRoot: () => undefined,
	};
	registerCodeConnectCliTools(server as never, deps);
	const h: Harness = {
		root,
		pkg,
		spawns,
		tools,
		deps,
		get connectorCalls() {
			return connector.calls.length;
		},
		setToken(t) {
			token = t;
		},
		preview: (a, ctx) => tools.figma_preview_code_connect({ repoRoot: root, ...a }, ctx),
		publish: (a, ctx) => tools.figma_publish_code_connect({ repoRoot: root, ...a }, ctx),
		unpublish: (a, ctx) => tools.figma_unpublish_code_connect({ repoRoot: root, ...a }, ctx),
	};
	return h;
}
