/**
 * ES2017 syntax guard for generated plugin scripts (spec §14.7). Not a test
 * file: plugin-scripts.test.ts runs it over every script it generates.
 *
 * The script is wrapped exactly as code.js's EXECUTE_CODE handler wraps it,
 * parsed as JavaScript with the TypeScript compiler API, and walked for syntax
 * newer than ES2017 + async/await, which Figma's plugin sandbox may lack:
 * optional chaining, `??`, logical assignment, binding-less catch, object
 * spread/rest, BigInt, numeric separators, class fields, private names,
 * for-await, and ES2018+ regex features. Any parse diagnostic fails too.
 */

import * as ts from "typescript";

export function wrapLikeCodeJs(code: string): string {
	return "(async function() {\n" + code + "\n})()";
}

export function scriptSyntaxProblems(code: string): string[] {
	const problems: string[] = [];
	const wrapped = wrapLikeCodeJs(code);
	if (/[\u2028\u2029]/.test(code)) problems.push("raw U+2028/U+2029 in the script (must be escaped in the literal)");

	const out = ts.transpileModule(wrapped, {
		fileName: "script.js",
		reportDiagnostics: true,
		compilerOptions: { target: ts.ScriptTarget.ES2017, allowJs: true, module: ts.ModuleKind.None },
	});
	for (const d of out.diagnostics ?? []) problems.push(`diagnostic: ${ts.flattenDiagnosticMessageText(d.messageText, "\n")}`);

	const sf = ts.createSourceFile("script.js", wrapped, ts.ScriptTarget.ES2017, true, ts.ScriptKind.JS);
	const parseDiagnostics = (sf as unknown as { parseDiagnostics?: ts.Diagnostic[] }).parseDiagnostics ?? [];
	for (const d of parseDiagnostics) problems.push(`parse: ${ts.flattenDiagnosticMessageText(d.messageText, "\n")}`);

	const at = (n: ts.Node, what: string) => {
		const { line, character } = sf.getLineAndCharacterOfPosition(n.getStart(sf));
		problems.push(`${what} at ${line + 1}:${character + 1}: ${n.getText(sf).slice(0, 60)}`);
	};
	const visit = (n: ts.Node): void => {
		if ((ts.isPropertyAccessExpression(n) || ts.isElementAccessExpression(n) || ts.isCallExpression(n)) && n.questionDotToken) at(n, "optional chaining");
		if (ts.isBinaryExpression(n)) {
			const k = n.operatorToken.kind;
			if (k === ts.SyntaxKind.QuestionQuestionToken) at(n, "nullish coalescing");
			if (k === ts.SyntaxKind.BarBarEqualsToken || k === ts.SyntaxKind.AmpersandAmpersandEqualsToken || k === ts.SyntaxKind.QuestionQuestionEqualsToken) {
				at(n, "logical assignment");
			}
		}
		if (ts.isCatchClause(n) && !n.variableDeclaration) at(n, "catch without a binding");
		if (ts.isSpreadAssignment(n)) at(n, "object spread");
		if (ts.isBindingElement(n) && n.dotDotDotToken && ts.isObjectBindingPattern(n.parent)) at(n, "object rest");
		if (n.kind === ts.SyntaxKind.BigIntLiteral) at(n, "BigInt literal");
		if (ts.isNumericLiteral(n) && n.getText(sf).includes("_")) at(n, "numeric separator");
		if (ts.isPropertyDeclaration(n)) at(n, "class field");
		if (ts.isPrivateIdentifier(n)) at(n, "private name");
		if (ts.isForOfStatement(n) && n.awaitModifier) at(n, "for await");
		if (n.kind === ts.SyntaxKind.RegularExpressionLiteral) {
			const text = n.getText(sf);
			const flags = text.slice(text.lastIndexOf("/") + 1);
			if (/[sdv]/.test(flags)) at(n, "ES2018+ regex flag");
			if (/\(\?<[=!]/.test(text)) at(n, "regex lookbehind");
			if (/\(\?<[A-Za-z]/.test(text)) at(n, "regex named group");
			if (/\\[pP]\{/.test(text)) at(n, "regex property escape");
		}
		ts.forEachChild(n, visit);
	};
	visit(sf);
	return problems;
}

/** Same check, throwing with every problem listed (for tests that want one assertion). */
export function assertScriptSyntax(code: string, label = "script"): void {
	const problems = scriptSyntaxProblems(code);
	if (problems.length) throw new Error(`${label} is not ES2017-safe:\n${problems.join("\n")}`);
}
