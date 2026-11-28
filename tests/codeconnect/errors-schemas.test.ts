/**
 * Error envelope, shared Zod fragments (Gemini-safe JSON Schema) and hashing.
 */

import { z } from "zod";
import { CcError, maskSecrets, toErrorPayload, toToolError } from "../../src/core/codeconnect/errors";
import { canonicalJson, sha256Hex } from "../../src/core/codeconnect/hash";
import { LIMITS } from "../../src/core/codeconnect/limits";
import {
	Configs,
	FigmaUrl,
	FileKey,
	InlineFiles,
	Label,
	NodeId,
	Project,
	PropOverrideSchema,
	RelPath,
	RepoRoot,
} from "../../src/core/codeconnect/schemas";

describe("errors", () => {
	it("toToolError returns { error, code, hint? } with isError", () => {
		const r = toToolError(new CcError("CC_PLAN_MISMATCH", "The files changed since the dry run."));
		expect(r.isError).toBe(true);
		expect(JSON.parse(r.content[0].text)).toEqual({
			error: "The files changed since the dry run.",
			code: "CC_PLAN_MISMATCH",
			hint: "Run the dry run again and review it.",
		});
		expect(toErrorPayload(new CcError("CC_BUSY", "busy", "wait"))).toEqual({ error: "busy", code: "CC_BUSY", hint: "wait" });
		expect(toErrorPayload("boom")).toEqual({ error: "boom", code: "CC_INTERNAL" });
	});

	it("masks token-like strings in any error message", () => {
		const token = `figd_${"A".repeat(30)}`;
		const payload = toErrorPayload(new Error(`request failed with ${token} and X-Figma-Token: abc123`));
		expect(payload.error).not.toContain(token);
		expect(payload.error).not.toContain("abc123");
		expect(payload.error).toContain("[REDACTED]");
		expect(maskSecrets("Authorization=Bearer.x")).toBe("Authorization=[REDACTED]");
		expect(maskSecrets("figu_short")).toBe("figu_short");
	});
});

describe("hash", () => {
	it("sha256Hex and key-order-insensitive canonical JSON", () => {
		expect(sha256Hex("abc")).toBe("ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");
		expect(canonicalJson({ b: 1, a: { d: [3, { y: 1, x: 2 }], c: undefined } })).toBe('{"a":{"d":[3,{"x":2,"y":1}]},"b":1}');
		expect(canonicalJson({ a: 1, b: 2 })).toBe(canonicalJson({ b: 2, a: 1 }));
	});
});

// Same conversion the MCP SDK applies to tool schemas.
const toJson = (schema: z.ZodType) => z.toJSONSchema(schema, { target: "draft-7", io: "input" }) as Record<string, unknown>;

function walk(node: unknown, visit: (n: Record<string, unknown>) => void): void {
	if (Array.isArray(node)) node.forEach((n) => walk(n, visit));
	else if (node && typeof node === "object") {
		visit(node as Record<string, unknown>);
		for (const v of Object.values(node)) walk(v, visit);
	}
}

describe("schemas", () => {
	const fragments: Record<string, z.ZodType> = {
		NodeId,
		FileKey,
		FigmaUrl,
		RepoRoot,
		Project,
		RelPath,
		Label,
		Configs,
		InlineFiles,
		PropOverrideSchema,
	};

	it("convert to strictly typed JSON Schema (no empty schemas, no null types, no propertyNames)", () => {
		for (const [name, schema] of Object.entries(fragments)) {
			const json = toJson(schema);
			walk(json, (n) => {
				const keys = Object.keys(n).filter((k) => k !== "$schema" && k !== "description");
				const isSchemaNode = "type" in n || "anyOf" in n || "oneOf" in n || "allOf" in n || "const" in n || "enum" in n;
				if (n === json) expect({ name, typed: isSchemaNode }).toEqual({ name, typed: true });
				expect(keys.length === 0 && n !== json).toBe(false);
				expect(n.type).not.toBe("null");
				expect(Array.isArray(n.type) && (n.type as string[]).includes("null")).toBe(false);
				expect("propertyNames" in n).toBe(false);
			});
		}
	});

	it("accept and reject the documented shapes", () => {
		expect(NodeId.safeParse("42:100").success).toBe(true);
		expect(NodeId.safeParse("42-100").success).toBe(true);
		expect(NodeId.safeParse("I1:2;3:4").success).toBe(true);
		expect(NodeId.safeParse("abc").success).toBe(false);
		expect(FileKey.safeParse("AbCdEfGhIjKlMnOpQrStUv").success).toBe(true);
		expect(FileKey.safeParse("short").success).toBe(false);
		expect(FigmaUrl.safeParse("https://www.figma.com/design/K/x?node-id=1-2").success).toBe(true);
		expect(FigmaUrl.safeParse("http://www.figma.com/design/K/x?node-id=1-2").success).toBe(false);
		for (const ok of ["React", "Web Components", "Objective-C UIKit", "TEST-CONSOLE", "Swift (iOS)"]) {
			expect(Label.safeParse(ok).success).toBe(true);
		}
		for (const bad of ["", " React", "a".repeat(41), "React\nX", "-x"]) expect(Label.safeParse(bad).success).toBe(false);
		expect(Configs.safeParse("auto").success).toBe(true);
		expect(Configs.safeParse(["a/figma.config.json"]).success).toBe(true);
		expect(Configs.safeParse(Array(21).fill("x")).success).toBe(false);
		expect(InlineFiles.safeParse([{ path: "a.figma.ts", content: "x" }]).success).toBe(true);
		expect(InlineFiles.safeParse([{ path: "", content: "x" }]).success).toBe(false);
		expect(InlineFiles.safeParse([{ path: "a", content: "x".repeat(LIMITS.inlineFileBytes + 1) }]).success).toBe(false);
		expect(PropOverrideSchema.safeParse({ figmaProperty: "State", codeProp: "aria-invalid" }).success).toBe(true);
		expect(PropOverrideSchema.safeParse({ figmaProperty: "Label", codeProp: "children" }).success).toBe(true);
		expect(PropOverrideSchema.safeParse({ figmaProperty: "Size", values: [{ figma: "Large", code: "lg" }, { figma: "XL", omit: true }, { figma: "N", code: 2 }] }).success).toBe(true);
		expect(PropOverrideSchema.safeParse({ figmaProperty: "Size", codeProp: "not valid" }).success).toBe(false);
		expect(PropOverrideSchema.safeParse({ figmaProperty: "Size", values: [{ figma: "L", code: null }] }).success).toBe(false);
	});
});
