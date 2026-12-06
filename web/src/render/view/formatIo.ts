type FieldValue = string | number | boolean | bigint;

const fieldFormat = /\{([+-]?)([FINES]|0+)(\d{0,2})\}/giu;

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

/** Format the steady-state value without interpreting the format as code. */
export function formatIoOutput(value: unknown, format: string, locale: string): string {
  if (!isFieldValue(value)) return "";
  if (!format || !supportsIoFormat(format)) return String(value);

  return format.replace(fieldFormat, (_match, sign: string, specifier: string, digits: string) => {
    const type = specifier.toUpperCase();
    if (type === "S") return digits ? [...String(value)].slice(0, Number(digits)).join("") : String(value);

    const numeric = typeof value === "bigint" ? value : Number(value);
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
      const exponential = Number(numeric).toExponential(precision).toUpperCase();
      return sign === "+" && numeric >= 0 ? "+" + exponential : exponential;
    }
    options.minimumFractionDigits = precision;
    options.maximumFractionDigits = precision;
    return numberFormatter(locale, options).format(numeric);
  });
}
