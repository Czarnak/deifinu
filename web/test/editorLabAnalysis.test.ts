import { describe, expect, it } from "vitest";
import { createAnalysis } from "../src/editorLab/analysis";
import type { Documents, Query, Surface } from "../src/editorLab/contracts";
import { broken, samples } from "../src/editorLab/samples";

const fixtures: Documents = {
  property: 'return Tags("PumpRunning").Read();',
  event: 'await Tags("MotorSpeed").Write(x);',
  motor: '/** @param {number} speed */\nexport function scale(speed) { return speed * 2; }',
  caller: 'import * as Motor from "MotorControl";\nexport function run() { return Motor.scale(2); }',
};

const analyze = createAnalysis();
function query(surface: Surface, kind: Query, text: string, offset = text.length, tagCount = 10_000) {
  return analyze({ id: 1, kind, surface, offset, documents: { ...fixtures, [surface]: text }, tagCount });
}

describe("editor comparison analysis", () => {
  it("reports all four broken samples and accepts their original counterparts", () => {
    for (const surface of ["property", "event", "motor", "caller"] as const) {
      const request = { id: 1, kind: "diagnostics", surface, tagCount: 10_000, offset: 0 } as const;
      expect(analyze({ ...request, documents: samples }).problems).toEqual([]);
      expect(analyze({ ...request, documents: { ...samples, [surface]: broken[surface] } }).problems)
        .not.toHaveLength(0);
    }
  });

  it("rechecks the 20 extra callers only for a MotorControl diagnostics request", () => {
    const request = { surface: "motor", kind: "diagnostics", offset: 0, tagCount: 10_000, id: 1 } as const;
    const documents = { ...samples, motor: samples.motor.replace("calculateSpeed", "calculateRPM") };
    expect(analyze({ ...request, documents }).fanOut).toEqual({ checked: 20, broken: 20 });
    expect(analyze({ ...request, documents: samples }).fanOut).toEqual({ checked: 20, broken: 0 });
    expect(analyze({ ...request, documents, kind: "hover" }).fanOut).toBeUndefined();
  });

  it("checks ordinary JavaScript in the intended handler or module context", () => {
    for (const surface of ["property", "event", "motor", "caller"] as const) {
      expect(query(surface, "diagnostics", fixtures[surface]).problems).toEqual([]);
    }
    expect(query("property", "diagnostics", 'return Tags("MotorSpeed").Read();').problems)
      .toContainEqual(expect.objectContaining({ code: 2322 }));
    expect(query("event", "diagnostics", 'Tags("MotorSpeed").Write(false);').problems)
      .toContainEqual(expect.objectContaining({ code: 2345 }));
  });

  it("maps bad calls and hover to the visible UTF-16 offsets after a wrapper, CRLF and emoji", () => {
    const text = '// Żółć 🧰\r\nconst running = Tags("PumpRunning").Read();\r\nreturn running.toFixed(2);';
    const from = text.indexOf("toFixed");
    expect(query("property", "diagnostics", text).problems)
      .toContainEqual(expect.objectContaining({ code: 2339, from, to: from + 7 }));
    const read = text.indexOf("Read");
    const methodHover = query("property", "hover", text, read + 2).hover;
    expect(methodHover).toMatchObject({ from: read, to: read + 4 });
    expect(methodHover?.text).toContain("boolean");
    const tag = text.indexOf("PumpRunning");
    const tagHover = query("property", "hover", text, tag + 2).hover;
    expect(tagHover).toMatchObject({ from: tag, to: tag + "PumpRunning".length });
    expect(tagHover?.text).toContain("boolean");
    const broken = "return (";
    const [problem] = query("property", "diagnostics", broken).problems!;
    expect(problem?.to).toBe(broken.length);
  });

  it("limits literal suggestions in a large project and replaces the whole string content", () => {
    const text = 'return Tags("Pumtypo").Read();';
    const from = text.indexOf("Pum");
    const tags = query("property", "completion", text, from + 3, 50_000).suggestions!;
    expect(tags).toHaveLength(50);
    expect(tags[0]).toMatchObject({ kind: "tag", label: "PumpRunning", from, to: from + 7 });
    const incomplete = 'Tags("Pump49998';
    expect(query("event", "completion", incomplete, incomplete.length, 50_000).suggestions)
      .toMatchObject([{ label: "Pump49998" }]);
    expect(query("event", "completion", incomplete).suggestions).toEqual([]);
    const shadowed = 'const Tags = name => name; Tags("Pum';
    expect(query("event", "completion", shadowed).suggestions?.some(s => s.kind === "tag")).toBe(false);
  });

  it("suggests and filters members on a partially typed tag expression", () => {
    const text = 'return Tags("PumpRunning").';
    expect(query("property", "completion", text).suggestions?.map(s => s.label)).toEqual(["Read", "Write"]);
    expect(query("property", "completion", text + "Re").suggestions)
      .toMatchObject([{ label: "Read", kind: "method", from: text.length, to: text.length + 2 }]);
  });

  it("updates an unchanged caller when its imported draft changes and forbids ambient browser imports", () => {
    const documents = { ...fixtures, motor: fixtures.motor.replace("scale", "convert") };
    const base = { surface: "caller", documents, id: 2, tagCount: 10_000 } as const;
    expect(analyze({ ...base, kind: "diagnostics", offset: 0 }).problems)
      .toContainEqual(expect.objectContaining({ code: 2339 }));
    expect(analyze({ ...base, kind: "completion", offset: fixtures.caller.indexOf("scale") }).suggestions)
      .toMatchObject([{ label: "convert" }]);
    expect(query("caller", "diagnostics", fixtures.caller).problems).toEqual([]);
    expect(query("motor", "diagnostics", 'import { read } from "missing";\ndocument.write(read());').problems)
      .toHaveLength(2);
  });
});
