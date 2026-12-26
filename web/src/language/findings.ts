import ts from "typescript";
import type { AnalysisContext } from "./context";
import type { Fix, Problem } from "./contracts";
import { rules, type RuleId } from "./rules";
import { unifiedMemberPath } from "./unifiedSymbols";

const registry = new Map(rules.map(rule => [rule.id, rule]));

/** Everything outside the visible draft belongs to the project, even in a parsed wrapper. */
export class Findings {
  private readonly unique = new Map<string, Problem>();
  constructor(readonly context: AnalysisContext) {}

  range(node: ts.Node) {
    const { document, file } = this.context;
    const from = document.toVisible(node.getStart(file));
    const to = document.toVisible(node.end);
    if (from !== undefined && to !== undefined) return { from, to };
  }

  report(id: RuleId, node: ts.Node | "header", message: string, fix?: Fix) {
    const range = node === "header" ? { from: 0, to: 0 } : this.range(node);
    if (!range) return;
    const { origin, severity } = registry.get(id)!;
    const key = id + "/" + range.from + "/" + range.to;
    if (!this.unique.has(key)) this.unique.set(key, {
      id, ...range, origin, severity, message,
      ...(node === "header" && { target: "header" }), ...(fix && { fixes: [fix] }),
    });
  }

  replacement(node: ts.Node, insert: string): Fix | undefined {
    const range = this.range(node);
    if (range) return { label: "Replace with " + insert, changes: [{ ...range, insert }] };
  }

  results(): Problem[] {
    return [...this.unique.values()].sort((a, b) => a.from - b.from || a.to - b.to);
  }
}

// High-confidence spelling edits only. A case correction outranks a single insertion,
// deletion, substitution or transposition. Two matching candidates mean no automatic edit.
function oneEdit(a: string, b: string): boolean {
  if (a.length > b.length) return oneEdit(b, a);
  if (b.length - a.length > 1 || a.length < 2) return false;
  let i = 0;
  while (i < a.length && a[i] === b[i]) i++;
  if (a.length !== b.length) return a.slice(i) === b.slice(i + 1);
  return a.slice(i + 1) === b.slice(i + 1) ||
    (a[i] === b[i + 1] && a[i + 1] === b[i] && a.slice(i + 2) === b.slice(i + 2));
}

// An index is a destination, even when it differs from a captured element by just one digit.
function indices(name: string) {
  return name.match(/\[[^[\]]*\]/gu)?.join("");
}

export function spelling(name: string, candidates: readonly { name: string }[]) {
  if (name.length > 200) return;
  const key = name.toLowerCase();
  const expectedIndices = indices(name);
  let result: string | undefined;
  let ambiguous = false;
  let caseMatch = false;
  for (const candidate of candidates) {
    if (Math.abs(candidate.name.length - key.length) > 1) continue;
    const lower = candidate.name.toLowerCase();
    if (lower === key) {
      if (caseMatch) return;
      caseMatch = true;
      ambiguous = false;
      result = candidate.name;
    } else if (!caseMatch && !ambiguous && oneEdit(key, lower) && indices(candidate.name) === expectedIndices) {
      if (result !== undefined) ambiguous = true;
      result = candidate.name;
    }
  }
  return ambiguous || result === name ? undefined : result;
}

export function ungroup(node: ts.Expression): ts.Expression {
  while (ts.isParenthesizedExpression(node)) node = node.expression;
  return node;
}

export function isPromise(type: ts.Type) {
  return Boolean(type.getProperty("then") && type.getProperty("catch"));
}

export function isFunctionValue(type: ts.Type) {
  return type.getCallSignatures().length > 0;
}

export function methodReference(findings: Findings, expr: ts.Expression): boolean {
  const member = ungroup(expr);
  const type = findings.context.checker.getTypeAtLocation(member);
  if (!isFunctionValue(type)) return false;
  const end = findings.range(member)?.to;
  // Only a known zero-argument read has a suitable fix. A write, callback or an
  // arbitrary user-defined function could have very different side effects.
  const read = ts.isPropertyAccessExpression(member) && unifiedMemberPath(findings.context, member) === "Tag.Read";
  findings.report("quality.method", member, "This refers to a function without calling it. Check whether you need its result.",
    read && end !== undefined ? { label: "Call Read()", changes: [{ from: end, to: end, insert: "()" }] } : undefined);
  return true;
}
