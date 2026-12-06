import { compileExpression, evaluateExpression, expressionTruth, type CompiledExpression } from "./expression";
import type { TagLookup, TagSample } from "./evaluate";
import type { RawProperties } from "../normalize";
import { record, stringValue } from "./tagValues";

export interface ExpressionRow {
  expression: CompiledExpression;
  value: unknown;
  definition: RawProperties;
}

export type ExpressionBinding =
  | { kind: "expression"; rows: readonly ExpressionRow[]; otherwise: unknown }
  | { kind: "expression-value"; expression: CompiledExpression }
  | { kind: "unsupported"; reason: string };

export function bindingField(raw: RawProperties, name: string): unknown {
  if (Object.hasOwn(raw, name)) return raw[name];
  const typed = Object.entries(raw).find(([key]) => key.startsWith(`${name} AS `));
  if (!typed) return undefined;
  const [key, value] = typed;
  if (key === `${name} AS Bool` && typeof value === "string") {
    if (/^(?:true|1)$/i.test(value)) return true;
    if (/^(?:false|0)$/i.test(value)) return false;
  }
  return value;
}

function failedExpression(source: unknown, detail: string): ExpressionBinding {
  return { kind: "unsupported", reason: `Cannot evaluate expression ${JSON.stringify(source ?? "")}: ${detail}` };
}

export function readExpressionValue(value: unknown): ExpressionBinding {
  const source = stringValue(value) ?? stringValue(record(value)?.expression);
  if (source === undefined) return failedExpression(value, "Expression text is missing.");
  const compiled = compileExpression(source);
  return compiled.ok ? { kind: "expression-value", expression: compiled.expression }
    : failedExpression(source, compiled.message);
}

export function readExpressionTable(rows: readonly unknown[], otherwise: unknown, compiled: boolean): ExpressionBinding {
  const expressions: ExpressionRow[] = [];
  for (const raw of rows) {
    const definition = record(raw);
    if (!definition) return failedExpression(raw, "The expression row is malformed.");
    const source = compiled ? definition.condition : bindingField(definition, "Condition");
    const expression = readExpressionValue(source);
    if (expression.kind !== "expression-value") return expression;
    const value = compiled ? definition.value : bindingField(definition, "Value");
    expressions.push({ expression: expression.expression, value, definition });
  }
  return { kind: "expression", rows: expressions, otherwise };
}

type ResolvableExpression = Exclude<ExpressionBinding, { kind: "unsupported" }>;

export function evaluateExpressionBinding(binding: ResolvableExpression, tags: TagLookup) {
  const samples = new Map<string, TagSample>();
  const read = (expression: CompiledExpression) => {
    for (const name of expression.tags) {
      const sample = tags.get(name);
      if (sample) samples.set(name, sample);
    }
    return evaluateExpression(expression, (name) => samples.get(name)?.value);
  };
  // Keep reads for all rows, even when a preceding row wins.
  const results = binding.kind === "expression"
    ? binding.rows.map(({ expression }) => read(expression)) : [read(binding.expression)];
  const reads = [...samples.values()];
  if (binding.kind === "expression-value") {
    const result = results[0]!;
    return result.ok ? { status: "resolved" as const, value: result.value, reads }
      : { status: "unresolved" as const, message: result.message, reads };
  }
  for (const [index, result] of results.entries()) {
    if (!result.ok) return { status: "unresolved" as const, message: result.message, reads };
    if (expressionTruth(result.value) && binding.rows[index]?.value != null) {
      return { status: "resolved" as const, value: binding.rows[index].value, reads, matched: index };
    }
  }
  return binding.otherwise == null
    ? { status: "unresolved" as const, message: "The expression table has no matching value or default.", reads }
    : { status: "resolved" as const, value: binding.otherwise, reads, matched: "default" as const };
}
