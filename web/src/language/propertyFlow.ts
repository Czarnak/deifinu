import ts from "typescript";
import { Findings, isFunctionValue, isPromise, methodReference, ungroup } from "./findings";

type Exit = "next" | "throw" | "break" | "continue" | ts.ReturnStatement;

function sequence(statements: readonly ts.Statement[]) {
  const exits = new Set<Exit>(["next"]);
  for (const statement of statements) {
    if (!exits.delete("next")) break;
    for (const exit of outcomes(statement)) exits.add(exit);
  }
  return exits;
}

function constant(test: ts.Expression) {
  const expr = ungroup(test);
  if (expr.kind === ts.SyntaxKind.TrueKeyword) return true;
  if (expr.kind === ts.SyntaxKind.FalseKeyword) return false;
  return undefined;
}

/** Track only exits from the current handler. Never enter nested functions or class bodies. */
function outcomes(statement: ts.Statement): Set<Exit> {
  if (ts.isReturnStatement(statement)) return new Set([statement]);
  if (ts.isThrowStatement(statement)) return new Set(["throw"]);
  if (ts.isBreakStatement(statement)) return new Set(["break"]);
  if (ts.isContinueStatement(statement)) return new Set(["continue"]);
  if (ts.isBlock(statement)) return sequence(statement.statements);
  if (ts.isIfStatement(statement)) {
    const condition = constant(statement.expression);
    const exits = condition === false ? new Set<Exit>() : outcomes(statement.thenStatement);
    if (condition !== true) {
      if (statement.elseStatement) for (const exit of outcomes(statement.elseStatement)) exits.add(exit);
      else exits.add("next");
    }
    return exits;
  }
  if (ts.isTryStatement(statement)) {
    const exits = outcomes(statement.tryBlock);
    if (statement.catchClause) {
      exits.delete("throw");
      for (const exit of outcomes(statement.catchClause.block)) exits.add(exit);
    }
    if (!statement.finallyBlock) return exits;
    const final = outcomes(statement.finallyBlock);
    if (final.delete("next")) for (const exit of exits) final.add(exit);
    return final;
  }
  if (ts.isSwitchStatement(statement)) {
    const exits = new Set<Exit>();
    let hasDefault = false;
    let fallsThrough = true;
    // Each case is an entry. Fall-through uses the following clause's exit.
    for (const clause of statement.caseBlock.clauses) {
      if (ts.isDefaultClause(clause)) hasDefault = true;
      const branch = sequence(clause.statements);
      fallsThrough = branch.delete("next");
      for (const exit of branch) exits.add(exit === "break" ? "next" : exit);
    }
    if (!hasDefault || fallsThrough) exits.add("next");
    return exits;
  }
  if (ts.isForStatement(statement) || ts.isWhileStatement(statement) || ts.isDoStatement(statement)
    || ts.isForInStatement(statement) || ts.isForOfStatement(statement)) {
    const test = ts.isForStatement(statement) ? !statement.condition || constant(statement.condition)
      : ts.isWhileStatement(statement) || ts.isDoStatement(statement) ? constant(statement.expression) : undefined;
    if (test === false && !ts.isDoStatement(statement)) return new Set(["next"]);
    const exits = outcomes(statement.statement);
    const breaks = exits.delete("break");
    const repeats = exits.delete("next");
    const continues = exits.delete("continue");
    if (breaks || (test !== true && (!ts.isDoStatement(statement) || repeats || continues))) exits.add("next");
    return exits;
  }
  if (ts.isLabeledStatement(statement)) {
    const exits = outcomes(statement.statement);
    if (exits.delete("break")) exits.add("next");
    return exits;
  }
  return new Set(["next"]);
}

function valueKind(type: ts.Type) {
  if (type.flags & (ts.TypeFlags.Any | ts.TypeFlags.Unknown | ts.TypeFlags.Never | ts.TypeFlags.TypeParameter)) return;
  if (type.flags & ts.TypeFlags.BooleanLike) return "boolean";
  if (type.flags & ts.TypeFlags.NumberLike) return "number";
  if (type.flags & ts.TypeFlags.StringLike) return "string";
  if (type.flags & (ts.TypeFlags.Undefined | ts.TypeFlags.Void)) return "undefined";
  if (type.flags & ts.TypeFlags.Null) return "null";
  if (isPromise(type)) return "Promise";
  if (isFunctionValue(type)) return "function";
  return "object";
}

export function propertyChecks(findings: Findings, body: ts.Block) {
  const { binding, input, checker } = findings.context;
  const expected = binding.returnType ?? input.returnType;
  const seen = new Set<string>();

  function checkValue(expression: ts.Expression) {
    const value = ungroup(expression);
    if (ts.isConditionalExpression(value)) {
      if (constant(value.condition) !== false) checkValue(value.whenTrue);
      if (constant(value.condition) !== true) checkValue(value.whenFalse);
      return;
    }
    const type = checker.getTypeAtLocation(value);
    for (const possible of type.isUnion() ? type.types : [type]) {
      const kind = valueKind(possible);
      if (!kind) continue;
      if (kind === "function" && methodReference(findings, value)) return;
      if (kind === "Promise") {
        findings.report("property.async", value, "The result is a Promise. A synchronous property requires an immediate value.");
        return;
      }
      if (kind === "undefined" || kind === "null" || (expected && expected !== "unknown" && expected !== kind)) {
        findings.report("property.type", value, "This path returns " + kind + ". Expected " +
          (expected && expected !== "unknown" ? expected : "a property value") + ".");
        return;
      }
      if (!expected && seen.size && !seen.has(kind)) {
        findings.report("property.type", value, "The property returns different types on different paths.");
      }
      seen.add(kind);
    }
  }

  const paths = sequence(body.statements);
  for (const exit of paths) {
    if (typeof exit === "string") continue;
    if (!exit.expression) findings.report("property.return", exit, "This return statement supplies no property value.");
    else checkValue(exit.expression);
  }
  if (!paths.has("next")) return;
  const last = body.statements.at(-1);
  const expression = last && ts.isExpressionStatement(last) ? last.expression : undefined;
  const from = expression && findings.range(expression)?.from;
  const safe = expression && expected && valueKind(checker.getTypeAtLocation(expression)) === expected &&
    !ts.isBinaryExpression(expression) && !ts.isStringLiteral(expression);
  findings.report("property.return", "header", "This property can finish without returning a value.",
    safe && from !== undefined ? { label: "Return the final expression", changes: [{ from, to: from, insert: "return " }] } : undefined);
}
