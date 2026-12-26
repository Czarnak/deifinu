import { describe, expect, it } from "vitest";
import { coerceTagInput } from "../src/render/bindings/tagInput";
import { formatIoOutput, parseIoInput, supportsIoFormat } from "../src/render/view/formatIo";

describe.each([
  { locale: "en-US", decimal: ".", group: "," },
  { locale: "de-DE", decimal: ",", group: "." },
  { locale: "pl-PL", decimal: ",", group: "\u00a0" },
])("editable I/O in $locale", ({ locale, decimal, group }) => {
  function typed(input: string, format: string, dataType: string) {
    const parsed = parseIoInput(input, format, locale, dataType);
    return parsed.ok ? coerceTagInput(dataType, parsed.value) : undefined;
  }

  it.each(["Real", "LReal"])("uses the displayed precision when editing %s", dataType => {
    const cases = [
      { format: "P {+N2} Pa", value: 12345.6789, display: `P +12${group}345${decimal}68 Pa`,
        stored: 12345.68, edit: `P -12${group}345${decimal}67 Pa`, changed: -12345.67 },
      { format: "{F3}", value: -0.1234, display: `-0${decimal}123`, stored: -0.123,
        edit: `0${decimal}000`, changed: 0 },
      { format: "{+E2} V", value: 1234.56, display: `+1${decimal}23E+3 V`, stored: 1230,
        edit: `+1${decimal}24E+3 V`, changed: 1240 },
      { format: "{E1}", value: -0.001234, display: `-1${decimal}2E-3`, stored: -0.0012,
        edit: `-2${decimal}5e-2`, changed: -0.025 },
      { format: "{E0}", value: 0, display: "0E+0", stored: 0, edit: "9E2", changed: 900 },
    ];
    for (const { format, value, display, stored, edit, changed } of cases) {
      expect(formatIoOutput(value, format, locale, dataType), format).toBe(display);
      expect(typed(display, format, dataType), display).toBe(stored);
      expect(typed(edit, format, dataType), edit).toBe(changed);
    }
    expect(typed(`1${group}23${decimal}50`, "{N2}", dataType)).toBeUndefined();
    expect(typed(`1${decimal}23E+-3`, "{E2}", dataType)).toBeUndefined();
  });

  it("preserves exact integer forms, rejects exponent writes and leaves text literal", () => {
    const wide = "9007199254740993";
    for (const format of ["{I}", "{000000000000000000}", "{N2}", "{F2}", "{H16,2}", "{B64,4}"]) {
      const display = formatIoOutput(wide, format, locale, "LWord");
      expect(typed(display, format, "LWord"), format).toBe(wide);
      const edit = formatIoOutput("9007199254740992", format, locale, "LWord");
      expect(typed(edit, format, "LWord"), format).toBe("9007199254740992");
    }
    const lossy = formatIoOutput(wide, "{E2}", locale, "LWord");
    expect(typed(lossy, "{E2}", "LWord")).toBeUndefined();
    expect(typed("1E+3", "{E2}", "Int")).toBeUndefined();
    const literal = `0001${decimal}23E+3`;
    expect(formatIoOutput(literal, "{E2}", locale, "WString")).toBe(literal);
    expect(typed(literal, "{E2}", "WString")).toBe(literal);
  });
});

it("accepts the German scientific edit from 1.23E+3 to 1.24E+3 without relaxing grouping", () => {
  expect(parseIoInput("1.24E+3", "{E2}", "de-DE", "Real")).toEqual({ ok: true, value: "1.24E+3" });
  expect(parseIoInput("1.234E+3", "{E3}", "de-DE", "LReal")).toEqual({ ok: true, value: "1.234E+3" });
  expect(parseIoInput("1.24", "{E2}", "de-DE", "Real")).toMatchObject({ ok: false });
  expect(parseIoInput("1.24E+3", "{N2}", "de-DE", "Real")).toMatchObject({ ok: false });
  expect(parseIoInput("1.2.3E+3", "{E2}", "de-DE", "Real")).toMatchObject({ ok: false });
});

it("preserves hexadecimal values beyond JavaScript's safe integer range", () => {
  expect(supportsIoFormat("{H16,2}")).toBe(true);
  expect(formatIoOutput("18446744073709551615", "{H16,2}", "en-US")).toBe("FF FF FF FF FF FF FF FF");
  expect(parseIoInput("FF FF FF FF FF FF FF FF", "{H16,2}", "en-US", "LWord"))
    .toEqual({ ok: true, value: "18446744073709551615" });
});

it("keeps wide integers exact in decimal formats and through localized input", () => {
  expect(formatIoOutput("9007199254740992", "{I}", "en-US")).toBe("9007199254740992");
  expect(formatIoOutput("9007199254740993", "{I}", "en-US")).toBe("9007199254740993");
  expect(formatIoOutput("-9223372036854775808", "{I21}", "en-US")).toBe("-009223372036854775808");
  expect(formatIoOutput("9007199254740993", "{000000000000000000}", "en-US")).toBe("009007199254740993");
  expect(formatIoOutput("18446744073709551615", "{F2}", "en-US")).toBe("18446744073709551615.00");

  const formatted = formatIoOutput("18446744073709551615", "{N2}", "de-DE");
  expect(formatted).toBe("18.446.744.073.709.551.615,00");
  expect(parseIoInput(formatted, "{N2}", "de-DE", "ULInt"))
    .toEqual({ ok: true, value: "18446744073709551615" });
});

it("keeps numeric-looking text literal and the existing Real and scientific formats", () => {
  expect(formatIoOutput("00012", "{I}", "en-US", "WString")).toBe("00012");
  expect(formatIoOutput("42.75", "{F1}", "de-DE", "Real")).toBe("42,8");
  expect(formatIoOutput("9007199254740993", "{+E3}", "en-US", "LWord")).toBe("+9.007E+15");
});

it("reads the grouped binary value shown by Unified and rejects nonbinary digits", () => {
  expect(formatIoOutput(80, "{B8,4}", "en-US")).toBe("0101 0000");
  expect(parseIoInput("0101 0000", "{B8,4}", "en-US", "Byte")).toEqual({ ok: true, value: "80" });
  expect(parseIoInput("0b0102", "{B8,4}", "en-US", "Byte")).toMatchObject({ ok: false });
  expect(parseIoInput("-01", "{B8,4}", "en-US", "Byte")).toMatchObject({ ok: false });
});

it("reads a localized decimal and strips format affixes without accepting malformed grouping", () => {
  expect(parseIoInput("1.234,75 bar", "{N2} bar", "de-DE", "Real")).toEqual({ ok: true, value: "1234.75" });
  expect(parseIoInput("0,25", "{F2}", "pl-PL", "Real")).toEqual({ ok: true, value: "0.25" });
  expect(parseIoInput("1,2.50", "{N2}", "en-US", "Real")).toMatchObject({ ok: false });
  expect(parseIoInput("Motor", "{S}", "en-US", "WString")).toEqual({ ok: true, value: "Motor" });
});
