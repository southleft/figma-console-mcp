/**
 * ES2017 syntax check for generated plugin scripts (not a test file). The script is wrapped the way
 * code.js's EXECUTE_CODE handler wraps it and parsed with the TypeScript compiler API; any parse
 * error, or syntax newer than ES2017 + async/await that the plugin sandbox may lack (optional
 * chaining, `??`, logical assignment, binding-less catch, object spread/rest, class fields,
 * numeric separators, BigInt, for-await), is reported.
 */
import * as ts from "typescript";

export function wrapLikeCodeJs(code: string): string {
	return `(async function() {\n${code}\n})()`;
}

export function es2017Problems(code: string): string[] {
	const problems: string[] = [];
	if (/[\u2028\u2029]/.test(code))
		problems.push("raw U+2028/U+2029 in the script");
	const src = wrapLikeCodeJs(code);
	const sf = ts.createSourceFile(
		"script.js",
		src,
		ts.ScriptTarget.ES2017,
		true,
		ts.ScriptKind.JS,
	);
	const diags =
		(sf as unknown as { parseDiagnostics?: ts.Diagnostic[] })
			.parseDiagnostics ?? [];
	for (const d of diags)
		problems.push(
			`parse: ${ts.flattenDiagnosticMessageText(d.messageText, "\n")}`,
		);
	const at = (n: ts.Node, what: string) => {
		const { line, character } = sf.getLineAndCharacterOfPosition(
			n.getStart(sf),
		);
		problems.push(
			`${what} at ${line + 1}:${character + 1}: ${n.getText(sf).slice(0, 60)}`,
		);
	};
	const visit = (n: ts.Node): void => {
		if (
			(ts.isPropertyAccessExpression(n) ||
				ts.isElementAccessExpression(n) ||
				ts.isCallExpression(n)) &&
			n.questionDotToken
		)
			at(n, "optional chaining");
		if (ts.isBinaryExpression(n)) {
			const k = n.operatorToken.kind;
			if (k === ts.SyntaxKind.QuestionQuestionToken)
				at(n, "nullish coalescing");
			if (
				k === ts.SyntaxKind.QuestionQuestionEqualsToken ||
				k === ts.SyntaxKind.BarBarEqualsToken ||
				k === ts.SyntaxKind.AmpersandAmpersandEqualsToken
			)
				at(n, "logical assignment");
		}
		if (ts.isCatchClause(n) && !n.variableDeclaration)
			at(n, "binding-less catch");
		if (ts.isSpreadAssignment(n)) at(n, "object spread");
		if (
			ts.isObjectBindingPattern(n) &&
			n.elements.some((e) => !!e.dotDotDotToken)
		)
			at(n, "object rest");
		if (ts.isBigIntLiteral(n)) at(n, "BigInt");
		if (ts.isNumericLiteral(n) && n.getText(sf).includes("_"))
			at(n, "numeric separator");
		if (ts.isForOfStatement(n) && n.awaitModifier) at(n, "for await");
		if (ts.isPropertyDeclaration(n)) at(n, "class field");
		ts.forEachChild(n, visit);
	};
	visit(sf);
	return problems;
}
