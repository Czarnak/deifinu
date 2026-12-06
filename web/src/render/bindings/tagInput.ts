import { integerValue, isTextType, numberValue } from "./evaluate";

export type ScalarTagValue = boolean | number | string;

const integerTypes: Readonly<Record<string, number>> = {
  sint: 8, usint: -8, byte: -8,
  int: 16, uint: -16, word: -16,
  dint: 32, udint: -32, dword: -32,
  lint: 64, ulint: -64, lword: -64,
};

const durationUnits: Readonly<Record<string, bigint>> = {
  d: 86_400_000_000_000n, h: 3_600_000_000_000n, m: 60_000_000_000n,
  s: 1_000_000_000n, ms: 1_000_000n, us: 1000n, ns: 1n,
};

function readInteger(input: unknown): bigint | undefined {
  if (typeof input === "number") return Number.isSafeInteger(input) ? BigInt(input) : undefined;
  if (typeof input !== "string") return undefined;
  const text = input.trim();
  const signedRadix = /^([+-])(0[box][\da-f]+|(?:[a-z]+#)?(?:16|8|2)#[\da-f_]+)$/i.exec(text);
  if (signedRadix) {
    const magnitude = integerValue(signedRadix[2]);
    return magnitude === undefined || signedRadix[1] === "+" ? magnitude : -magnitude;
  }
  const typedInteger = /^[a-z]+#([+-]?\d+)$/i.exec(text);
  return integerValue(typedInteger?.[1] ?? text);
}

function boundedInteger(value: bigint | undefined, width: number): number | string | undefined {
  if (value === undefined) return undefined;
  const bits = BigInt(width < 0 ? -width : width - 1);
  const exclusiveMax = 1n << bits;
  const min = width < 0 ? 0n : -exclusiveMax;
  if (value < min || value >= exclusiveMax) return undefined;
  return Number.isSafeInteger(Number(value)) ? Number(value) : String(value);
}

function temporalValue(input: unknown, dateOnly: boolean): string | undefined {
  if (typeof input !== "string") return undefined;
  const text = input.trim().replace(/^(?:date_and_time|datetime|dtl|dt|date|d)#/i, "")
    .replace(/^(\d{4}-\d{2}-\d{2})-/, "$1T");
  if (text.length > 40) return undefined;
  const pattern = /^(\d{4})-(\d{2})-(\d{2})(?:T(\d{2}):(\d{2})(?::(\d{2})(?:\.\d{1,9})?)?(?:Z|[+-]\d{2}:\d{2})?)?$/i;
  const match = pattern.exec(text);
  if (!match || dateOnly !== (match[4] === undefined) || !Number.isFinite(Date.parse(text))) return undefined;
  const date = new Date(`${text.slice(0, 10)}T00:00:00Z`);
  const [, year, month, day, hour] = match;
  return date.getUTCFullYear() === Number(year) && date.getUTCMonth() + 1 === Number(month)
    && date.getUTCDate() === Number(day) && (hour === undefined || Number(hour) < 24) ? text : undefined;
}

function durationValue(input: unknown, long: boolean): number | string | undefined {
  const literal = typeof input === "string" && /^(?:ltime|lt|time|t)#([+-]?)([\d_a-z]+)$/i.exec(input.trim());
  if (!literal) return boundedInteger(readInteger(input), long ? 64 : 32);
  const units = literal[2]!.toLowerCase().replaceAll("_", "");
  if (units.length > 128 || !/^(?:\d+(?:ms|us|ns|d|h|m|s))+$/.test(units)) return undefined;
  let nanos = 0n;
  for (const [, amount, unit] of units.matchAll(/(\d+)(ms|us|ns|d|h|m|s)/g)) {
    nanos += BigInt(amount!) * durationUnits[unit!]!;
  }
  if (literal[1] === "-") nanos = -nanos;
  if (!long && nanos % durationUnits.ms! !== 0n) return undefined;
  return boundedInteger(long ? nanos : nanos / durationUnits.ms!, long ? 64 : 32);
}

export function coerceTagInput(dataType: string, rawValue: unknown): ScalarTagValue | undefined {
  const type = dataType.trim().replace(/^chromdatatype_/i, "").toLowerCase();
  if (type === "bool") {
    if (typeof rawValue === "boolean") return rawValue;
    if (rawValue === 1 || typeof rawValue === "string" && /^(?:true|1)$/i.test(rawValue.trim())) return true;
    if (rawValue === 0 || typeof rawValue === "string" && /^(?:false|0)$/i.test(rawValue.trim())) return false;
    return undefined;
  }
  const width = Object.hasOwn(integerTypes, type) ? integerTypes[type] : undefined;
  if (width !== undefined) return boundedInteger(readInteger(rawValue), width);
  if (type === "real" || type === "lreal") {
    const value = typeof rawValue === "boolean" ? undefined : numberValue(rawValue);
    return value !== undefined && Number.isFinite(value) && (type !== "real" || Number.isFinite(Math.fround(value)))
      ? value : undefined;
  }
  if (isTextType(type)) {
    const limit = /^(?:w?char)$/.test(type) ? 1 : Number(/\[(\d+)\]$/.exec(type)?.[1] ?? Infinity);
    return typeof rawValue === "string" && rawValue.length <= limit ? rawValue : undefined;
  }
  if (/^(?:date|date_?and_?time|datetime|dt|dtl|ldatetime|ldt)$/.test(type)) {
    return temporalValue(rawValue, type === "date");
  }
  if (type === "time" || type === "ltime") return durationValue(rawValue, type === "ltime");
  return undefined;
}
