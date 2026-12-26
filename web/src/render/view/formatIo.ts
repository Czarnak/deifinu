import { integerValue, integerWidth, isRealType, isTextType } from "../bindings/scalarValues";

type FieldValue = string | number | boolean | bigint;

const fieldFormat = /\{(?:([BH])(\d{0,2})(?:,([0-8]))?|([+-]?)([FINES]|0+)(\d{0,2}))\}/giu;

function isFieldValue(value: unknown): value is FieldValue {
  return ["string", "number", "boolean", "bigint"].includes(typeof value);
}

function numberFormatter(locale: string, options: Intl.NumberFormatOptions) {
  try {
    return new Intl.NumberFormat(locale || undefined, options);
  } catch {
    return new Intl.NumberFormat(undefined, options);
  }
}

/** Whether all placeholders use the formats the static renderer understands. */
export function supportsIoFormat(format: string): boolean {
  return !format || (format.includes("{") && !/[{}]/.test(format.replace(fieldFormat, "")));
}

function formatRadix(value: FieldValue, radix: string, digits: string, block: string | undefined): string {
  const whole = typeof value === "bigint" ? value : integerValue(value);
  if (whole === undefined || whole < 0n) return String(value);
  const binary = radix.toUpperCase() === "B";
  const width = Math.min(binary ? 64 : 16, Number(digits) || 1);
  const result = whole.toString(binary ? 2 : 16).toUpperCase().padStart(width, "0");
  const group = block === undefined ? binary ? 4 : 0 : Number(block);
  if (!group) return result;
  const groups: string[] = [];
  for (let end = result.length; end > 0; end -= group) {
    groups.unshift(result.slice(Math.max(0, end - group), end));
  }
  return groups.join(" ");
}

/** Format the steady-state value without interpreting the format as code. */
export function formatIoOutput(value: unknown, format: string, locale: string, dataType = ""): string {
  if (!isFieldValue(value)) return "";
  if (!format || !supportsIoFormat(format)) return String(value);

  return format.replace(fieldFormat, (
    _match, radix: string | undefined, width: string, block: string | undefined,
    sign: string, specifier: string, digits: string,
  ) => {
    if (radix) return isTextType(dataType) ? String(value) : formatRadix(value, radix, width, block);
    const type = specifier.toUpperCase();
    if (type === "S") return digits ? [...String(value)].slice(0, Number(digits)).join("") : String(value);

    if (isTextType(dataType)) return String(value);
    const whole = typeof value === "bigint" ? value :
      typeof value === "string" && !isRealType(dataType) ? integerValue(value) : undefined;
    const numeric = whole ?? Number(value);
    if (typeof numeric === "number" && (!Number.isFinite(numeric) || value === "")) return String(value);

    const options: Intl.NumberFormatOptions = {
      useGrouping: type === "N",
      signDisplay: sign === "+" ? "always" : "auto",
    };
    if (type === "I" || type.startsWith("0")) {
      options.minimumIntegerDigits = Math.min(21, type === "I" ? Number(digits) || 1 : type.length);
      options.maximumFractionDigits = 0;
      return numberFormatter(locale, options).format(typeof numeric === "number" ? Math.trunc(numeric) : numeric);
    }

    const precision = digits ? Math.min(9, Number(digits)) : 2;
    if (type === "E") {
      // Preserve toExponential's precision and signed ASCII exponent, localizing the mantissa.
      const decimal = numberFormatter(locale, options).formatToParts(1.1).find(part => part.type === "decimal");
      const exponential = Number(numeric).toExponential(precision).toUpperCase().replace(".", decimal?.value ?? ".");
      return sign === "+" && numeric >= 0 ? "+" + exponential : exponential;
    }
    options.minimumFractionDigits = precision;
    options.maximumFractionDigits = precision;
    return numberFormatter(locale, options).format(numeric);
  });
}

type IoInput = { ok: true; value: string } | { ok: false; error: string };

function stripAffixes(input: string, prefix: string, suffix: string): string {
  const start = input.startsWith(prefix) ? prefix.length : 0;
  const end = input.endsWith(suffix) ? input.length - suffix.length : input.length;
  return input.slice(start, end);
}

function parseRadixInput(input: string, binary: boolean): IoInput {
  const bits = input.replace(/\s/gu, "");
  const valid = binary ? /^(?:0b)?([01]{1,64})$/i : /^(?:0[xh])?([\da-f]{1,16})$/i;
  const value = valid.exec(bits)?.[1];
  if (value) return { ok: true, value: BigInt((binary ? "0b" : "0x") + value).toString() };
  return { ok: false, error: binary ? "Enter a binary value with up to 64 bits." : "Enter a hexadecimal value with up to 16 digits." };
}

function parseDecimal(input: string, locale: string, scientific: boolean): IoInput {
  const plain = numberFormatter(locale, { useGrouping: false });
  const grouped = numberFormatter(locale, { useGrouping: true, signDisplay: "always" });
  const parts = grouped.formatToParts(-1234567.5);
  const decimal = parts.find(({ type }) => type === "decimal")?.value ?? ".";
  const group = parts.find(({ type }) => type === "group")?.value ?? "";
  const minus = parts.find(({ type }) => type === "minusSign")?.value ?? "-";
  const plus = grouped.formatToParts(1).find(({ type }) => type === "plusSign")?.value ?? "+";
  const glyphs = Array.from({ length: 10 }, (_, digit) => plain.format(digit));
  const digitsOf = (value: string) => glyphs.reduce(
    (result, glyph, digit) => result.replaceAll(glyph, String(digit)), value.replace(/\p{Bidi_Control}/gu, ""),
  );
  const normal = digitsOf(input.trim()).replaceAll(minus, "-").replaceAll(plus, "+");
  const fail: IoInput = { ok: false, error: "Enter a number in the field's display format." };
  // An explicit scientific mantissa can also use the original ungrouped dot notation.
  const dottedExponent = scientific && /[eE]/.test(normal);
  const separator = !normal.includes(decimal) && (group !== "." || dottedExponent) ? "." : decimal;
  const partsOfNumber = normal.split(separator);
  if (partsOfNumber.length > 2) return fail;
  const [whole = "", fraction] = partsOfNumber;
  let integer = whole;
  if (group && integer.includes(group)) {
    const unsigned = integer.replace(/^[+-]/, "");
    const ungrouped = unsigned.replaceAll(group, "");
    if (!/^\d+$/.test(ungrouped)) return fail;
    const expected = digitsOf(grouped.format(BigInt(ungrouped))).replaceAll(plus, "+").replace(/^\+/, "");
    if (expected !== unsigned) return fail;
    integer = whole.slice(0, whole.length - unsigned.length) + ungrouped;
  }
  const value = fraction === undefined ? integer : `${integer}.${fraction}`;
  return /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/.test(value) ? { ok: true, value } : fail;
}

export function parseIoInput(input: string, format: string, locale: string, dataType: string): IoInput {
  const [pattern, additional] = [...format.matchAll(fieldFormat)];
  if (!pattern || additional || !supportsIoFormat(format)) return { ok: true, value: input };
  const [match, radix, , , , specifier] = pattern;
  const start = pattern.index ?? 0;
  const value = stripAffixes(input, format.slice(0, start), format.slice(start + match.length));
  if (isTextType(dataType) || specifier?.toUpperCase() === "S") return { ok: true, value };
  if (radix) return parseRadixInput(value, radix.toUpperCase() === "B");
  const parsed = parseDecimal(value, locale, specifier?.toUpperCase() === "E" && isRealType(dataType));
  if (!parsed.ok || integerWidth(dataType) === undefined) return parsed;
  // Fixed-point formats add decimal zeros even when the process value is an integer.
  const whole = /^([+-]?\d+)\.0+$/.exec(parsed.value)?.[1];
  return whole === undefined ? parsed : { ok: true, value: whole };
}
