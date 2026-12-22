import ts from "typescript";
import type { AnalysisContext } from "./context";
import type { Problem } from "./contracts";
import { Findings, isPromise, methodReference, spelling, ungroup } from "./findings";
import { importFix } from "./importEdits";
import { projectChecks } from "./projectChecks";
import { propertyChecks } from "./propertyFlow";

const externalGlobals = new Set([
  "window", "document", "navigator", "localStorage", "sessionStorage", "fetch", "WebSocket", "XMLHttpRequest",
  "alert", "confirm", "prompt", "console", "process", "require", "Buffer", "exports", "module", "__dirname",
]);

function nodeAt(file: ts.SourceFile, position: number): ts.Node {
  let node: ts.Node = file;
  for (;;) {
    const child: ts.Node | undefined = ts.forEachChild(node, n => n.pos <= position && n.end > position ? n : undefined);
    if (!child) return node;
    node = child;
  }
}

function unifiedType(type: ts.Type) {
  return type.symbol?.declarations?.some(decl => decl.getSourceFile().fileName === "/unified.d.ts");
}

// TypeScript's JS expando inference misses fields initialized inside the
// function itself, for example "next.n = (next.n || 0) + 1". Require a
// direct write through the same symbol in this function, never a namesake.
function ownFunctionFields(checker: ts.TypeChecker) {
  const cache = new Map<ts.FunctionDeclaration, Set<string>>();
  return (access: ts.PropertyAccessExpression) => {
    if (!ts.isIdentifier(access.expression)) return false;
    const symbol = checker.getSymbolAtLocation(access.expression);
    const fn = symbol?.valueDeclaration;
    if (!fn || !ts.isFunctionDeclaration(fn) || !fn.body || ts.findAncestor(access, ts.isFunctionLike) !== fn) return false;
    const previous = cache.get(fn);
    if (previous) return previous.has(access.name.text);
    const fields = new Set<string>();
    function collect(node: ts.Node) {
      if (ts.isFunctionLike(node) || ts.isClassLike(node)) return;
      if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.EqualsToken &&
        ts.isPropertyAccessExpression(node.left) && ts.isIdentifier(node.left.expression) &&
        checker.getSymbolAtLocation(node.left.expression) === symbol) fields.add(node.left.name.text);
      ts.forEachChild(node, collect);
    }
    collect(fn.body);
    cache.set(fn, fields);
    return fields.has(access.name.text);
  };
}

function memberProblem(findings: Findings, node: ts.Node, message: string, owns: ReturnType<typeof ownFunctionFields>) {
  const { checker, modules } = findings.context;
  const access = node.parent;
  if (!ts.isPropertyAccessExpression(access) || access.name !== node || owns(access)) return;
  const receiver = checker.getTypeAtLocation(access.expression);
  if (receiver.flags & (ts.TypeFlags.Any | ts.TypeFlags.Unknown)) return;
  const candidate = spelling(access.name.text, checker.getPropertiesOfType(receiver));
  const fix = candidate && ts.isIdentifier(node) && /^[$_\p{ID_Start}][$\p{ID_Continue}]*$/u.test(candidate)
    ? findings.replacement(node, candidate) : undefined;
  // An exported object or class also originates in a module, but only the
  // namespace itself has a source file as its symbol declaration.
  if (receiver.symbol?.declarations?.some(decl => ts.isSourceFile(decl) && modules.has(decl.fileName))) {
    findings.report("project.export", node, "The selected module does not export " + access.name.text + ".", fix);
  } else if (unifiedType(receiver)) {
    if (candidate) findings.report("api.member", node, "Unknown member in the local reference. Did you mean " + candidate + "?", fix);
    else findings.report("api.unknown", node, "The local Unified reference does not cover " + access.name.text +
      ". Check your target version before relying on it.");
  } else {
    findings.report("js.member", node, message, fix);
  }
}

// In ordinary JavaScript a new positional parameter is optional unless its contract says otherwise.
function missingContract(checker: ts.TypeChecker, call: ts.CallExpression) {
  const declaration = checker.getResolvedSignature(call)?.getDeclaration();
  if (!declaration || declaration.getSourceFile().isDeclarationFile) return false;
  if (call.arguments.length >= declaration.parameters.length) return false;
  return !declaration.parameters.slice(call.arguments.length).some(parameter =>
    !parameter.dotDotDotToken && !parameter.questionToken && !parameter.initializer &&
    ts.getJSDocParameterTags(parameter).some(tag => !tag.isBracketed &&
      tag.typeExpression?.type.kind !== ts.SyntaxKind.JSDocOptionalType));
}

function callProblem(findings: Findings, node: ts.Node, message: string, countMismatch: boolean) {
  const { checker } = findings.context;
  const call = ts.findAncestor(node, ts.isCallExpression);
  if (call && countMismatch && missingContract(checker, call)) return;
  const receiver = call && ts.isPropertyAccessExpression(call.expression) ? call.expression.expression : undefined;
  const host = call && (unifiedType(checker.getTypeAtLocation(call.expression)) ||
    (receiver && unifiedType(checker.getTypeAtLocation(receiver))));
  findings.report(host ? "api.call" : "js.call", node, message);
}

function checkTypeScript(findings: Findings) {
  const { context: ctx } = findings;
  const { file, service, document, fileName } = ctx;
  const owns = ownFunctionFields(ctx.checker);
  const messages = service.getSemanticDiagnostics(fileName);
  for (const diagnostic of messages) {
    if (diagnostic.start === undefined || document.toVisible(diagnostic.start) === undefined) continue;
    const node = nodeAt(file, diagnostic.start);
    const message = ts.flattenDiagnosticMessageText(diagnostic.messageText, " ");
    switch (diagnostic.code) {
      case 2304: case 2552: case 2580: case 2584: case 2591: case 2592: {
        if (!ts.isIdentifier(node) || ts.isTypeOfExpression(node.parent)) break;
        if (externalGlobals.has(node.text)) {
          findings.report("compatibility.host", node, node.text + " is outside the configured Unified PC host declarations. " +
            "Check availability on the target.");
        } else {
          findings.report("js.name", node, "No declaration for " + node.text + " was found in the checked scope.",
            importFix(ctx, node));
        }
        break;
      }
      case 2339: case 2551:
        memberProblem(findings, node, message, owns);
        break;
      case 2305: case 2459: case 2460: case 2614: case 2724: case 1192:
        findings.report("project.export", node, "The resolved module does not export this name.");
        break;
      case 2349: case 2351: case 2345: case 2554: case 2555: case 2575: case 2769:
        callProblem(findings, node, message, diagnostic.code === 2554 || diagnostic.code === 2555);
        break;
      case 2322: case 2540: {
        const host = ts.isPropertyAccessExpression(node.parent) &&
          unifiedType(ctx.checker.getTypeAtLocation(node.parent.expression));
        findings.report(host ? diagnostic.code === 2540 ? "api.readonly" : "api.call" : "js.type", node, message);
        break;
      }
      case 1117: findings.report("js.duplicate", node, message); break;
      case 2448: case 2454: case 2450: findings.report("js.initialization", node, message); break;
      case 6133: case 6192: case 6196: case 6198: case 6199: findings.report("quality.unused", node, message); break;
      case 7027: findings.report("quality.unreachable", node, message); break;
      // TS grammar errors, module availability and generated sources are handled by
      // the syntax validator or dependency resolver. Neither is repeated as a warning.
    }
  }
}

function condition(findings: Findings, expression: ts.Expression) {
  if (ts.isBinaryExpression(expression) && expression.operatorToken.kind === ts.SyntaxKind.EqualsToken) {
    findings.report("quality.assignment", expression.operatorToken, "This assigns a value in the condition. Check whether a comparison was intended.");
    return;
  }
  const value = ungroup(expression);
  if (ts.isBinaryExpression(value) && (value.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken ||
    value.operatorToken.kind === ts.SyntaxKind.BarBarToken)) {
    condition(findings, value.left);
    condition(findings, value.right);
  } else if (ts.isPrefixUnaryExpression(value) && value.operator === ts.SyntaxKind.ExclamationToken) {
    condition(findings, value.operand);
  } else if (ts.isIdentifier(value) || ts.isPropertyAccessExpression(value)) methodReference(findings, value);
}

function shadowing(findings: Findings, node: ts.VariableDeclaration | ts.ParameterDeclaration) {
  if (!ts.isIdentifier(node.name)) return;
  const scope = ts.findAncestor(node.parent, n => ts.isBlock(n) || ts.isFunctionLike(n));
  if (!scope || !scope.parent) return;
  const { checker, file } = findings.context;
  const outer = checker.resolveName(node.name.text, scope.parent, ts.SymbolFlags.Value, true);
  if (outer && outer !== checker.getSymbolAtLocation(node.name) && outer.declarations?.some(d => d.getSourceFile() === file)) {
    findings.report("quality.shadow", node.name, "This declaration hides another " + node.name.text + " in an outer scope.");
  }
}

function quality(findings: Findings, node: ts.Node) {
  if (ts.isIfStatement(node) || ts.isWhileStatement(node) || ts.isDoStatement(node)) condition(findings, node.expression);
  else if (ts.isConditionalExpression(node) || ts.isForStatement(node)) {
    if (node.condition) condition(findings, node.condition);
  } else if (ts.isEmptyStatement(node) && (ts.isIfStatement(node.parent) || ts.isWhileStatement(node.parent) ||
    ts.isForStatement(node.parent) || ts.isForOfStatement(node.parent) || ts.isForInStatement(node.parent))) {
    findings.report("quality.empty", node, "This semicolon creates an empty statement. Check the following statement’s scope.");
  } else if (ts.isVariableDeclaration(node) || ts.isParameter(node)) {
    shadowing(findings, node);
  } else if (ts.isExpressionStatement(node)) {
    const value = ungroup(node.expression);
    if (ts.isIdentifier(value) || ts.isPropertyAccessExpression(value)) methodReference(findings, value);
    if (ts.isCallExpression(value) && isPromise(findings.context.checker.getTypeAtLocation(value)) &&
      !(ts.isPropertyAccessExpression(value.expression) && value.expression.name.text === "catch")) {
      findings.report("quality.promise", value, "The returned Promise is discarded. Check where rejections are handled.");
    }
  }
}

/** Call only after mandatory checks pass. Never produce a blocking finding here. */
export function diagnostics(context: AnalysisContext): Problem[] {
  const findings = new Findings(context);
  const project = projectChecks(findings);
  const { file, document, input } = context;
  const handler = document.handler ? file.statements.find((s): s is ts.FunctionDeclaration =>
    ts.isFunctionDeclaration(s) && s.name?.text === document.handler) : undefined;
  if (document.handler && (!handler || !handler.body)) return [];
  checkTypeScript(findings);
  function visit(node: ts.Node, outer: boolean) {
    quality(findings, node);
    project.check(node, outer);
    ts.forEachChild(node, child => visit(child, outer && !ts.isFunctionLike(child) && !ts.isClassLike(child)));
  }
  if (handler?.body) {
    visit(handler.body, true);
    if (input.kind === "property") propertyChecks(findings, handler.body);
  } else visit(file, false);
  project.finish();
  return findings.results();
}
