/**
 * Regenerates tests/fixtures/codeconnect/figma-contexts/*.json: the output of
 * CONTEXT_SCRIPT over the synthetic Acme UI document in
 * tests/codeconnect/figma-doc.ts, normalized the way the server reads it.
 *
 *   npx tsx scripts/codeconnect/dump-figma-contexts.ts
 *
 * It runs the plugin script against an in-memory fake of the Plugin API; it
 * never talks to Figma. figma-context-script.test.ts checks the fixtures still
 * match the script's output, so run this after changing the script or the doc.
 */

import * as fs from "node:fs";
import * as path from "node:path";
import { bridgeContext } from "../../src/core/codeconnect/figma-context.js";
import { fakeConnector, makeFigma } from "../../tests/codeconnect/fake-figma.js";
import { acmeDocument } from "../../tests/codeconnect/figma-doc.js";

export const CONTEXT_FIXTURES: Record<string, string> = {
	button: "10:30",
	card: "10:50",
	input: "10:70",
	"button-group": "10:90",
	"acme-button": "10:110",
	badge: "10:20",
};

async function main(): Promise<void> {
	const out = path.join(process.cwd(), "tests", "fixtures", "codeconnect", "figma-contexts");
	fs.mkdirSync(out, { recursive: true });
	const { figma } = makeFigma(acmeDocument());
	const connector = fakeConnector(figma);
	for (const [name, id] of Object.entries(CONTEXT_FIXTURES)) {
		const batch = await bridgeContext(connector, [id], { publishTimeoutMs: 20 });
		const r = batch.results[0];
		if (!r?.ok || !r.context) throw new Error(`No context for ${name}: ${JSON.stringify(r?.error)}`);
		fs.writeFileSync(path.join(out, `${name}.json`), `${JSON.stringify(r.context, null, "\t")}\n`);
		console.log(`wrote ${name}.json`);
	}
}

main().catch((e) => {
	console.error(e);
	process.exit(1);
});
