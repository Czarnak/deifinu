import type { TagRef } from "./tagStore";
import type { ScriptItemValue } from "../../scripts/scriptItemValues";
import { evaluateExpressionBinding, type ExpressionBinding } from "./expressionBindings";
import type { FlashPhases } from "./flashClock";
import { applyFlash, type BindingFlash, type FlashPattern } from "./flashValues";
import {
  integerPrecisionLoss, integerValue, isRealType, isTextType, isUnsafeInteger, isUnsafeIntegerValue, numberValue,
} from "./scalarValues";

export type TagValue = boolean | number | string | { readonly [member: string]: TagValue };

export interface TagSample {
  name: string;
  dataType: string;
  startValue?: string;
  source: "start" | "zero" | "simulated";
  value: TagValue;
  ref?: TagRef;
}

export type TagLookup = Pick<ReadonlyMap<string, TagSample>, "get">;

export interface RangeRow {
  from?: number | string | boolean;
  to?: number | string | boolean;
  value: unknown;
  flash?: FlashPattern;
}

export interface SingleBitRow {
  mask: bigint;
  condition: bigint;
  value: unknown;
  flash?: FlashPattern;
}

export type Converter =
  | { kind: "range"; rows: readonly RangeRow[]; otherwise: unknown }
  | { kind: "single-bit"; rows: readonly SingleBitRow[]; otherwise: unknown };

export type Binding =
  | { kind: "tag"; name: string; converter?: Converter }
  | { kind: "flashing"; first: unknown; flash?: FlashPattern }
  | { kind: "property-link"; name: string; converter?: Converter }
  | { kind: "script" }
  | ExpressionBinding;

type Strategy = "direct" | "range" | "single-bit" | "converter-default" | "first-flash-state" | "expression"
  | "property-link" | "resource-list";

export interface ScriptResult {
  readonly value?: ScriptItemValue;
  readonly completedAt: number;
}

export interface InterfaceValue {
  value: unknown;
  tag?: TagSample;
  dataType?: string;
}

type BindingTrace = {
  tag?: TagSample;
  writable?: true;
  reads?: readonly TagSample[];
  matched?: number | "default" | "first";
  flash?: BindingFlash;
  completedAt?: number;
};

export type BindingEvaluation = BindingTrace & (
  | { status: "resolved"; value: unknown; strategy: Strategy; message: string }
  | { status: "resolved"; value: ScriptItemValue; strategy: "script"; completedAt: number; message: string }
  | { status: "unresolved"; code: string; message: string }
  | { status: "pending"; strategy: "script"; message: string }
);

export function evaluateBinding(binding: Binding, tags: TagLookup, live = false,
  readInterface?: (name: string) => InterfaceValue | undefined, phases?: FlashPhases,
  scriptResult?: ScriptResult): BindingEvaluation {
  if (binding.kind === "unsupported") return notEvaluated(binding.reason);
  if (binding.kind === "script") {
    if (scriptResult?.value !== undefined) return { status: "resolved", strategy: "script", value: scriptResult.value,
      completedAt: scriptResult.completedAt, message: "Script dynamization." };
    return { status: "pending", strategy: "script",
      ...(scriptResult && { completedAt: scriptResult.completedAt }),
      message: scriptResult ? "The script left this property unchanged." : "Waiting for a script result." };
  }
  if (binding.kind === "expression" || binding.kind === "expression-value") {
    const result = evaluateExpressionBinding(binding, tags);
    if (result.status === "unresolved") return { code: "binding-not-evaluated", ...result };
    const flash = binding.kind === "expression" && typeof result.matched === "number"
      ? binding.rows[result.matched]?.flash : undefined;
    return { ...result, ...applyFlash(result, flash, phases), strategy: "expression", message: "Expression value" };
  }
  if (binding.kind === "property-link") {
    const property = readInterface?.(binding.name);
    if (!property) return { status: "unresolved", code: "unresolved-property-link",
      message: `Interface property ${binding.name} has no current value.` };
    const dataType = property.dataType ?? property.tag?.dataType ?? "";
    if (isUnsafeIntegerValue(dataType, property.value)) {
      return precisionLoss("The interface property value", property.tag);
    }
    return binding.converter
      ? evaluateConverter(binding.converter, property.value, dataType, binding.name, property.tag, phases)
      : { status: "resolved", strategy: "property-link", value: property.value,
        message: `Interface property ${binding.name}`, ...(property.tag && { tag: property.tag }) };
  }
  if (binding.kind === "flashing") {
    return binding.first == null
      ? notEvaluated("The flashing binding has no first value.")
      : { status: "resolved", ...applyFlash({ value: binding.first }, binding.flash, phases),
        strategy: "first-flash-state", message: "Flashing value." };
  }

  const tag = tags.get(binding.name);
  if (!tag) {
    const name = binding.name || "(unnamed)";
    return { status: "unresolved", code: "unresolved-tag", message: `Tag ${name} has no ${live ? "current" : "at-rest"} value.` };
  }

  const source = { start: "start value", zero: "typed zero", simulated: "simulated value" }[tag.source];
  const label = `${tag.name} · ${source}`;
  if (isUnsafeIntegerValue(tag.dataType, tag.value)) {
    return precisionLoss("The tag value", tag);
  }
  return binding.converter ? evaluateConverter(binding.converter, tag.value, tag.dataType, label, tag, phases)
    : { status: "resolved", value: tag.value, strategy: "direct", message: label, tag };
}

function evaluateConverter(converter: Converter, input: unknown, dataType: string, label: string,
  sample: TagSample | undefined, phases?: FlashPhases): BindingEvaluation {
  const trace = sample ? { tag: sample } : {};
  if (converter.kind === "single-bit") {
    const bits = integerValue(input);
    if (bits === undefined) return notEvaluated("SingleBit requires a whole number or Boolean value.", sample);
    const matched = converter.rows.findIndex(({ mask, condition }) => (bits & mask) === condition);
    const row = converter.rows[matched];
    if (row && row.value != null) {
      return { status: "resolved", ...applyFlash(row, row.flash, phases), strategy: "single-bit", message: `${label} · SingleBit match`,
        matched, ...trace };
    }
  } else {
    if (converter.rows.length === 0) return notEvaluated("Range has no mapping rows.", sample);
    const kind = typeof input === "string" && isTextType(dataType) ? "text" : isRealType(dataType) ? "real" : "integer";
    if (kind === "integer") {
      if (isUnsafeInteger(input)) return precisionLoss("The tag value", sample);
      if (converter.rows.some((row) => isUnsafeInteger(row.from) || isUnsafeInteger(row.to))) {
        return precisionLoss("A range bound", sample);
      }
    }
    const value = rangeValue(input, kind);
    if (value === undefined) return notEvaluated("Range requires a comparable scalar tag value.", sample);
    const matched = converter.rows.findIndex((entry) => matchesRange(value, entry, kind));
    const row = converter.rows[matched];
    if (row && row.value != null) {
      return { status: "resolved", ...applyFlash(row, row.flash, phases), strategy: "range", message: `${label} · Range match`,
        matched, ...trace };
    }
  }

  if (converter.otherwise == null) return notEvaluated("The converter has no matching value or default.", sample);
  return {
    status: "resolved", value: converter.otherwise, strategy: "converter-default",
    message: `${label} · converter default`, matched: "default", ...trace,
  };
}

function notEvaluated(message: string, tag?: TagSample): BindingEvaluation {
  return { status: "unresolved", code: "binding-not-evaluated", message, ...(tag && { tag }) };
}

function precisionLoss(subject: string, tag?: TagSample): BindingEvaluation {
  return { ...integerPrecisionLoss(subject), ...(tag && { tag }) };
}

type RangeKind = "text" | "real" | "integer";
type RangeValue = string | number | bigint;

function matchesRange(value: RangeValue, row: RangeRow, kind: RangeKind): boolean {
  const start = row.from === undefined ? undefined : rangeValue(row.from, kind);
  const end = row.to === undefined ? undefined : rangeValue(row.to, kind);
  if (start === undefined && row.from !== undefined || end === undefined && row.to !== undefined) return false;
  return (start === undefined || start <= value) && (end === undefined || value <= end);
}

function rangeValue(value: unknown, kind: RangeKind): RangeValue | undefined {
  if (kind === "text") return String(value);
  if (kind === "integer") {
    const whole = integerValue(value);
    if (whole !== undefined) return whole;
  }
  const numeric = numberValue(value);
  if (numeric === undefined) return undefined;
  const floor = Math.floor(numeric);
  return kind === "real" ? floor : Number.isSafeInteger(floor) ? BigInt(floor) : undefined;
}
