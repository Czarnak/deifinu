import type { TagRef } from "./tagStore";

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
}

export interface SingleBitRow {
  mask: bigint;
  condition: bigint;
  value: unknown;
}

export type Converter =
  | { kind: "range"; rows: readonly RangeRow[]; otherwise: unknown }
  | { kind: "single-bit"; rows: readonly SingleBitRow[]; otherwise: unknown };

export type Binding =
  | { kind: "tag"; name: string; converter?: Converter }
  | { kind: "flashing"; first: unknown }
  | { kind: "unsupported"; reason: string };

type Strategy = "direct" | "range" | "single-bit" | "converter-default" | "first-flash-state";

export type BindingEvaluation =
  | { status: "resolved"; value: unknown; strategy: Strategy; message: string; tag?: TagSample }
  | { status: "unresolved"; code: "unresolved-tag" | "binding-not-evaluated"; message: string; tag?: TagSample };

export function evaluateBinding(binding: Binding, tags: TagLookup, live = false): BindingEvaluation {
  if (binding.kind === "unsupported") return notEvaluated(binding.reason);
  if (binding.kind === "flashing") {
    return binding.first == null
      ? notEvaluated("The flashing binding has no first value.")
      : { status: "resolved", value: binding.first, strategy: "first-flash-state", message: "First flashing value." };
  }

  const tag = tags.get(binding.name);
  if (!tag) {
    const name = binding.name || "(unnamed)";
    return { status: "unresolved", code: "unresolved-tag", message: `Tag ${name} has no ${live ? "current" : "at-rest"} value.` };
  }

  const source = { start: "start value", zero: "typed zero", simulated: "simulated value" }[tag.source];
  const label = `${tag.name} · ${source}`;
  const converter = binding.converter;
  if (!converter) return { status: "resolved", value: tag.value, strategy: "direct", message: label, tag };

  if (converter.kind === "single-bit") {
    const bits = integerValue(tag.value);
    if (bits === undefined) return notEvaluated("SingleBit requires a whole number or Boolean value.", tag);
    const row = converter.rows.find(({ mask, condition }) => (bits & mask) === condition);
    if (row && row.value != null) {
      return { status: "resolved", value: row.value, strategy: "single-bit", message: `${label} · SingleBit match`, tag };
    }
  } else {
    const value = rangeValue(tag.value, tag.dataType);
    if (value === undefined) return notEvaluated("Range requires a comparable scalar tag value.", tag);
    const row = converter.rows.find((entry) => matchesRange(value, entry));
    if (row && row.value != null) {
      return { status: "resolved", value: row.value, strategy: "range", message: `${label} · Range match`, tag };
    }
  }

  if (converter.otherwise == null) return notEvaluated("The converter has no matching value or default.", tag);
  return {
    status: "resolved", value: converter.otherwise, strategy: "converter-default",
    message: `${label} · converter default`, tag,
  };
}

function notEvaluated(message: string, tag?: TagSample): BindingEvaluation {
  return { status: "unresolved", code: "binding-not-evaluated", message, ...(tag && { tag }) };
}

function matchesRange(value: string | number, row: RangeRow): boolean {
  const start = rangeBound(row.from, value);
  const end = rangeBound(row.to, value);
  if (start === undefined && row.from !== undefined || end === undefined && row.to !== undefined) return false;
  return (start === undefined || start <= value) && (end === undefined || value <= end);
}

function rangeBound(bound: RangeRow["from"], value: string | number): string | number | undefined {
  if (bound === undefined) return undefined;
  return typeof value === "string" ? String(bound) : rangeValue(bound, "");
}

function rangeValue(value: TagValue, dataType: string): string | number | undefined {
  if (typeof value === "string" && isTextType(dataType)) return value;
  const numeric = numberValue(value);
  return numeric === undefined ? undefined : Math.floor(numeric);
}

export function isTextType(dataType: string): boolean {
  return /^(?:chromdatatype_)?w?(?:string|char)(?:\[\d+\])?$/i.test(dataType);
}

export function numberValue(value: unknown): number | undefined {
  const whole = integerValue(value);
  if (whole !== undefined) return Number(whole);
  const decimal = typeof value === "number" ? value :
    typeof value === "string" && /^[-+]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[-+]?\d+)?$/i.test(value.trim())
      ? Number(value) : NaN;
  return Number.isFinite(decimal) ? decimal : undefined;
}

export function integerValue(value: unknown): bigint | undefined {
  if (typeof value === "boolean") return value ? 1n : 0n;
  if (typeof value === "number" && Number.isInteger(value)) return BigInt(value);
  if (typeof value !== "string") return undefined;
  const text = value.trim();
  if (text.length > 128) return undefined;

  if (/^[+-]?\d+$/.test(text) || /^0(?:x[0-9a-f]+|b[01]+|o[0-7]+)$/i.test(text)) return BigInt(text);

  const radix = /^(?:[a-z]+#)?(16#([0-9a-f_]+)|8#([0-7_]+)|2#([01_]+))$/i.exec(text);
  const prefix = radix?.[2] ? "0x" : radix?.[3] ? "0o" : "0b";
  const digits = (radix?.[2] ?? radix?.[3] ?? radix?.[4])?.replaceAll("_", "");
  return digits ? BigInt(prefix + digits) : undefined;
}
