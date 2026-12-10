import { expect, it } from "vitest";
import { formatIoOutput, parseIoInput, supportsIoFormat } from "../src/render/view/formatIo";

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
