import { expect, it } from "vitest";
import { formatIoOutput, parseIoInput, supportsIoFormat } from "../src/render/view/formatIo";

it("preserves hexadecimal values beyond JavaScript's safe integer range", () => {
  expect(supportsIoFormat("{H16,2}")).toBe(true);
  expect(formatIoOutput("18446744073709551615", "{H16,2}", "en-US")).toBe("FF FF FF FF FF FF FF FF");
  expect(parseIoInput("FF FF FF FF FF FF FF FF", "{H16,2}", "en-US", "LWord"))
    .toEqual({ ok: true, value: "18446744073709551615" });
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
