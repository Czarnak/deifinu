import { bindingField } from "./bindingField";
import { compileExpression, evaluateExpression, expressionTruth, type CompiledExpression } from "./expression";
import type { TagLookup, TagSample } from "./evaluate";
import { rowFlash, type FlashPattern } from "./flashValues";
import { integerPrecisionLoss, integerValue, integerWidth, isUnsafeIntegerValue } from "./scalarValues";
import { record, stringValue } from "./tagValues";

export interface ExpressionRow {
  expression: CompiledExpression;
  value: unknown;
  flash?: FlashPattern;
}

export type ExpressionBinding =
  | { kind: "expression"; rows: readonly ExpressionRow[]; otherwise: unknown }
  | { kind: "expression-value"; expression: CompiledExpression }
  | { kind: "unsupported"; reason: string };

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
    const flash = rowFlash(definition, compiled);
    expressions.push({ expression: expression.expression, value, ...(flash && { flash }) });
  }
  return { kind: "expression", rows: expressions, otherwise };
}

type ResolvableExpression = Exclude<ExpressionBinding, { kind: "unsupported" }>;

export function evaluateExpressionBinding(binding: ResolvableExpression, tags: TagLookup) {
  const samples = new Map<string, TagSample>();
  const expressions = binding.kind === "expression" ? binding.rows.map(({ expression }) => expression) : [binding.expression];
  // Keep reads for all rows, even when a preceding row wins.
  for (const expression of expressions) {
    for (const name of expression.tags) {
      const sample = tags.get(name);
      if (sample) samples.set(name, sample);
    }
  }
  const reads = [...samples.values()];
  const unsafe = reads.find(({ dataType, value }) => isUnsafeIntegerValue(dataType, value));
  if (unsafe) return { ...integerPrecisionLoss("The tag value"), tag: unsafe, reads };

  const evaluate = (expression: CompiledExpression) => evaluateExpression(expression, (name) => {
    const sample = samples.get(name);
    // A bare tag expression still returns the stored value, including exact decimal text for display.
    if (expression.root.kind === "tag" || typeof sample?.value !== "string" || integerWidth(sample.dataType) === undefined) {
      return sample?.value;
    }
    return integerValue(sample.value) ?? sample.value;
  });
  if (binding.kind === "expression-value") {
    const result = evaluate(binding.expression);
    return result.ok ? { status: "resolved" as const, value: result.value, reads }
      : { status: "unresolved" as const, message: result.message, reads };
  }
  for (const [index, { expression, value }] of binding.rows.entries()) {
    const result = evaluate(expression);
    if (!result.ok) return { status: "unresolved" as const, message: result.message, reads };
    if (expressionTruth(result.value) && value != null) {
      return { status: "resolved" as const, value, reads, matched: index };
    }
  }
  return binding.otherwise == null
    ? { status: "unresolved" as const, message: "The expression table has no matching value or default.", reads }
    : { status: "resolved" as const, value: binding.otherwise, reads, matched: "default" as const };
}
