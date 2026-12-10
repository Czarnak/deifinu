const integerWidths: Readonly<Record<string, number>> = {
  sint: 8, usint: -8, byte: -8,
  int: 16, uint: -16, word: -16,
  dint: 32, udint: -32, dword: -32,
  lint: 64, ulint: -64, lword: -64,
};

export function scalarType(dataType: string): string {
  return dataType.trim().replace(/^chromdatatype_/i, "").toLowerCase();
}

export function integerWidth(dataType: string): number | undefined {
  const type = scalarType(dataType);
  return Object.hasOwn(integerWidths, type) ? integerWidths[type] : undefined;
}

export function isRealType(dataType: string): boolean {
  const type = scalarType(dataType);
  return type === "real" || type === "lreal";
}

export function isTextType(dataType: string): boolean {
  return /^w?(?:string|char)(?:\[\d+\])?$/.test(scalarType(dataType));
}

export function isUnsafeInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && !Number.isSafeInteger(value);
}

export function isUnsafeIntegerValue(dataType: string, value: unknown): boolean {
  return integerWidth(dataType) !== undefined && isUnsafeInteger(value);
}

export const precisionLossCode = "binding-precision-loss";

export function integerPrecisionLoss(subject: string) {
  return { status: "unresolved" as const, code: precisionLossCode,
    message: `${subject} has lost integer precision. Use an exact decimal string.` };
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
