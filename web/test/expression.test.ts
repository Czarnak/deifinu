import { describe, expect, it } from "vitest";
import { compileExpression, evaluateExpression, expressionTruth } from "../src/render/bindings/expression";
import { createExpressionTagResolver, expressionPropertyName } from "../src/render/bindings/expressionTags";

function evaluate(source: string, values: Readonly<Record<string, unknown>> = {}) {
  const compiled = compileExpression(source);
  if (!compiled.ok) throw new Error(compiled.message);
  return evaluateExpression(compiled.expression, (reference) => Object.hasOwn(values, reference) ? values[reference] : undefined);
}

function expectFailure(result: { ok: true } | { ok: false; message: string }, message: string): void {
  expect(result.ok).toBe(false);
  if (!result.ok) expect(result.message).toContain(message);
}

describe("WinCC Unified expressions", () => {
  it.each([
    ["10 + 100 / 2", 60],
    ["(10 + 100) / 2", 55],
    ["10 * 2 < 50", true],
    ["2 * 10 % 3", 2],
    ["2 ^ 3 ^ 2", 64],
    ["0 OR -2 AND NOT(0)", true],
    ["(TRUE OR FALSE) AND FALSE XOR TRUE", true],
    ["TRUE == 1 AND FALSE != 1", true],
    ["1 <= 1 AND 2 >= 1 AND 2 > 1 AND 1 < 2", true],
    ["AND32(-1,512)", 512],
    ["AND8(-1,257)", 1],
    ["OR16(0x10000, 256)", 256],
    ["XOR8(0xff, 1)", 254],
    ["NOT32(0)", 4294967295],
    ["SL8(0x81, 1)", 2],
    ["SR32(0x80000000, 31)", 1],
    ["SL32(1, 32)", 0],
    ["AND16(SL16(1, 12), 0x1000)", 4096],
  ])("evaluates %s with Unified precedence and bit widths", (source, value) => {
    expect(evaluate(source)).toEqual({ ok: true, value });
  });

  it.each([
    ["'A' == 'B'", "", "", true],
    ["'A' == 'B'", "A", "A", true],
    ["'A' == 'B'", "A", "B", false],
    [`'A' == "A"`, "A", "", true],
    [`'A' == "A"`, "", "", false],
  ])("evaluates %s with string samples %j and %j", (source, A, B, value) => {
    expect(evaluate(source, { A, B })).toEqual({ ok: true, value });
  });

  it.each([
    ['"a" != "A"', true],
    ['"A " == "A"', false],
    ['"" != 0', true],
    ['"9007199254740993" != 9007199254740992', true],
    ['9007199254740993 == 9007199254740993', true],
    ['9007199254740993 != 9007199254740992', true],
  ])("preserves text or numeric equality for %s", (source, value) => {
    expect(evaluate(source)).toEqual({ ok: true, value });
  });

  it.each([
    [`'DF_TextA' == "1"`, "1", true],
    [`'DF_TextA' == "1"`, "01", false],
    ["'DF_TextA' == 1", "1", true],
    ["'DF_TextA' == 1", "01", false],
  ])("evaluates %s for a WString containing %j", (source, DF_TextA, value) => {
    expect(evaluate(source, { DF_TextA })).toEqual({ ok: true, value });
  });

  it("decodes doubled double quotes in a literal without collecting a tag dependency", () => {
    const compiled = compileExpression('"A""B"');
    if (!compiled.ok) throw new Error(compiled.message);
    expect(compiled.expression.tags).toEqual([]);
    expect(evaluateExpression(compiled.expression, () => undefined)).toEqual({ ok: true, value: 'A"B' });
  });

  it("finds each dependency once in order and re-reads both export reference forms", () => {
    const ref = "@Enabled<local::12>@";
    const compiled = compileExpression(`'True' AND (${ref} OR 'Buffer[3].Count' > 2) AND 'True'`);
    if (!compiled.ok) throw new Error(compiled.message);
    expect(compiled.expression.tags).toEqual(["True", ref, "Buffer[3].Count"]);

    const values: Record<string, unknown> = { True: true, [ref]: false, "Buffer[3].Count": 2 };
    const read = (reference: string) => values[reference];
    expect(evaluateExpression(compiled.expression, read)).toEqual({ ok: true, value: false });
    values[ref] = true;
    expect(evaluateExpression(compiled.expression, read)).toEqual({ ok: true, value: true });
  });

  it("passes the exact encoded faceplate reference and preserves text-shaped tag names", () => {
    const ref = "@Flag<local >@";
    const values = { [ref]: true, "Bob's tag": 1, null: true, "1": 1 };
    expect(evaluate(`${ref} AND 'Bob''s tag' == '1' AND 'null'`, values)).toEqual({ ok: true, value: true });
  });

  it("resolves encoded faceplate references by local tag identity through nested members and arrays", () => {
    const resolve = createExpressionTagResolver([
      { objectId: 7, name: "Run", dataType: "Bool" },
      {
        objectId: "9", name: "Buffer", dataType: "ChromDataType_Array",
        member: {
          elementId: 11, name: "3", dataType: "Struct",
          member: { elementId: "13", name: ".Count", dataType: "Int" },
        },
      },
      { objectId: 9, name: "Other", dataType: "Bool" },
    ]);

    expect(resolve("@t<4294967295::7>@")).toBe("Run");
    expect(resolve("@t<4294967295::9.11>@")).toBe("Buffer[3]");
    expect(resolve("@t<4294967295::9.13>@")).toBe("Buffer[3].Count");
    expect(resolve("@t<4294967295::9>@")).toBeUndefined();
    expect(resolve("@t<3::7>@")).toBeUndefined();
    expect(resolve("@p<42.VISIBLE>@")).toBeUndefined();
    expect(resolve("@CurrentLanguage")).toBe("@CurrentLanguage");
    expect(resolve("Buffer[3].Count")).toBe("Buffer[3].Count");

    expect(resolve.resolveCompiledTagId({ systemId: 4294967295, objectId: 7, elementId: 1 })).toBe("Run");
    expect(resolve.resolveCompiledTagId({ systemId: "4294967295", objectId: 9, elementId: 13 })).toBe("Buffer[3].Count");
    expect(resolve.resolveCompiledTagId({ systemId: 4294967295, objectId: 9, elementId: 1 })).toBeUndefined();
    expect(resolve.resolveCompiledTagId({ systemId: 4294967295, objectId: 7, elementId: 17 })).toBeUndefined();
    expect(resolve.resolveCompiledTagId({ systemId: 3, objectId: 7, elementId: 1 })).toBeUndefined();
    expect(resolve.resolveCompiledTagId({ objectId: 7 })).toBeUndefined();
  });

  it("extracts the interface property from a compiled property token", () => {
    expect(expressionPropertyName("@p<42.Enabled>@")).toBe("Enabled");
    expect(expressionPropertyName("@p<42.Enabled>")).toBeUndefined();
    expect(expressionPropertyName("@t<4294967295::42>@")).toBeUndefined();
    expect(expressionPropertyName("Enabled")).toBeUndefined();
  });

  it("compares whole tag values beyond the Number precision limit without rounding", () => {
    expect(evaluate("'High' > 'Low'", { High: "9223372036854775807", Low: "9223372036854775806" }))
      .toEqual({ ok: true, value: true });
    expect(evaluate("AND8('High',255)", { High: "9223372036854775807" })).toEqual({ ok: true, value: 255 });
    expect(expressionTruth("0")).toBe(false);
    expect(expressionTruth("9223372036854775807")).toBe(true);
    expect(expressionTruth("Unrecognized text")).toBeUndefined();
  });

  it.each([
    ["NOT TRUE", "expected '('"],
    ["'A", "unterminated tag"],
    ["''", "empty tag"],
    ["@A<address>", "invalid faceplate reference"],
    ['"Status', "unterminated string literal"],
    ["UNKNOWN('A')", "unknown operator"],
    ["AND8(1)", "expected ','"],
    ["NOT16(1,2)", "expected ')'"],
    ["TRUE FALSE", "unexpected token"],
  ])("rejects malformed or unsupported syntax %s without evaluating it", (source, message) => {
    expectFailure(compileExpression(source), message);
  });

  it("reports unresolved scalar operands and invalid math distinctly", () => {
    expectFailure(evaluate("NOT('Missing')"), "Missing");
    expectFailure(evaluate("'Struct' > 0", { Struct: { Value: 1 } }), "scalar");
    expectFailure(evaluate("2 / 0"), "finite");
    expectFailure(evaluate("'Text' * 2", { Text: "ready" }), "numeric");
  });
});
