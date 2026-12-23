import { describe, expect, it } from "vitest";
import type { OpenedBundle } from "../src/bundle";
import { editGlobalScripts } from "../src/editor/globalScriptEdits";
import { projectVciScreen } from "../src/editor/projection";
import { editScreen } from "../src/editor/screenEdits";
import { checkSyntax, type SyntaxInput } from "../src/language/syntax";
import { currentScriptReference } from "../src/scriptEditing/localScriptSeed";

const yaml = [
  "#Version: 2.0", "Screens:", "  Pump:", "    ObjectType: HmiScreen",
  "    Layers:", "      Layer_0:", "        ObjectType: HmiLayerPart", "        Items:",
  "          Target:", "            ObjectType: HmiRectangle", "            Height: 20", "",
].join("\r\n");
const event: SyntaxInput = {
  path: "Panel/Screens/Pump.screen.hmi.yml", kind: "event", binding: "Tapped", yaml, text: "", original: "",
};
const property: SyntaxInput = { ...event, kind: "property", binding: "Visible" };
const global: SyntaxInput = { path: "source/Panel/Scripts/Motor.hmi.yml", kind: "new", text: "", original: "" };

function documentFor(input: SyntaxInput) {
  const result = checkSyntax(input);
  expect(result.problems).toEqual([]);
  const document = result.document!;
  for (let offset = 0; offset <= input.text.length; offset++) {
    expect(document.toVisible(document.toSource(offset))).toBe(offset);
  }
  return document;
}

describe("prospective Unified JavaScript", () => {
  it("uses the exact handler, retained helpers, pending imports and CRLF produced by the event writer", () => {
    const first = editScreen({ source: yaml, batch: { screen: "Pump", operations: [
      { op: "setEvent", item: "Target", event: "Tapped", action: { kind: "script", script: "return 1;" } },
    ] } });
    const retained = first.eventModule! + "function helper() { return 1; }\r\n";
    const text = "\n/** 🌡️ */\nawait m.run(helper());\n";
    const imports = [{ alias: "m", module: "Motor" }];
    const document = documentFor({ ...event, text, imports, retained, yaml: first.source });
    const applied = editScreen({ source: first.source, eventModule: retained, batch: { screen: "Pump", operations: [
      { op: "setEvent", item: "Target", event: "Tapped",
        action: { kind: "script", script: text.replaceAll("\n", "\r\n"), imports } },
    ] } });
    expect(applied.diagnostics).toEqual([]);
    expect(document.source).toBe(applied.eventModule);
    expect(document.handler).toBe("Deifinu_Tapped_2");
    expect(document.toVisible(0)).toBeUndefined();
    expect(document.toVisible(document.source.length - 1)).toBeUndefined();
    expect(document.source.slice(document.toSource(0), document.toSource(text.length))).toBe(text.replaceAll("\n", "\r\n"));
    const reopened = documentFor({ ...event, text, imports, retained: document.source, yaml: applied.source,
      current: "VirtualEventModule.Deifinu_Tapped_2" });
    expect(reopened.source).toBe(document.source);
    expect(reopened.handler).toBe(document.handler);
  });

  it("uses the trigger writer's synchronous signature and avoids collisions with retained escaped identifiers", () => {
    const first = editScreen({ source: yaml, batch: { screen: "Pump", operations: [
      { op: "setPropertyScript", item: "Target", property: "Visible", script: "return false;" },
    ] } });
    const retained = first.triggerModule! + "const \\u0044eifinu_Visible_Trigger_2 = 1;\r\n";
    const text = "return true;";
    const input = { ...property, text, yaml: first.source, retained };
    const document = documentFor(input);
    const applied = editScreen({ source: first.source, triggerModule: retained, batch: { screen: "Pump", operations: [
      { op: "setPropertyScript", item: "Target", property: "Visible", script: text },
    ] } });
    expect(applied.diagnostics).toEqual([]);
    expect(document.source).toBe(applied.triggerModule);
    expect(document.handler).toBe("Deifinu_Visible_Trigger_3");
    expect(checkSyntax(input).signature).toContain("(item, triggerDataSet)");
    expect(checkSyntax({ ...event, binding: "InputFinished" }).signature).toContain("(item, value)");
  });

  it("reuses a unique trigger identified by Property even when its Dynamics key differs", () => {
    const text = "return true;";
    const batch = { screen: "Pump", operations: [
      { op: "setPropertyScript" as const, item: "Target", property: "Visible", script: text },
    ] };
    const first = editScreen({ source: yaml, batch });
    const retained = first.triggerModule!;
    const source = first.source.replace("Visible:", "Dynamic_0:");
    expect(source).toContain("Dynamic_0:");
    const target = { kind: "property" as const, binding: "Visible", layer: "Layer_0", item: "Target", sourcePath: property.path };
    const reference = (source: string) => {
      const screen = projectVciScreen({ sourcePath: property.path, source, companions: { triggerModule: true } });
      return currentScriptReference({ screens: [screen] } as OpenedBundle, target);
    };
    const current = reference(source);
    expect(current).toBe("VirtualTriggerModule.Deifinu_Visible_Trigger_1");
    const document = documentFor({ ...property, text, original: text, current: current!, retained, yaml: source });
    const applied = editScreen({ source, triggerModule: retained, batch });
    expect(applied.diagnostics).toEqual([]);
    expect(document.source).toBe(retained);
    expect(document.source).toBe(applied.triggerModule);
    const duplicate = source.replace(/^( +)Dynamic_0:/mu, "$1Visible: {}\r\n$1Dynamic_0:");
    expect(reference(duplicate)).toBeUndefined();
    expect(editScreen({ source: duplicate, triggerModule: retained, batch }).diagnostics)
      .toMatchObject([{ code: "ambiguous_binding" }]);
  });

  it("maps both sides of the hidden global marker and keeps a module without exports isolated", () => {
    const text = "const value = '🟢';\n/** Value */\nexport function read() { return value; }";
    const document = documentFor({ ...global, text, original: "const x = 1;\r\n" });
    const result = editGlobalScripts({ files: {}, baseline: [], operations: [
      { op: "createGlobalScript", directory: "source/Panel/Scripts", name: "Motor", source: text.replaceAll("\n", "\r\n") },
    ] });
    expect(document.source).toBe(result.changes["source/Panel/Scripts/Motor.hmi.js"]);
    expect(document.toVisible(document.source.indexOf("Global definition"))).toBeUndefined();
    expect(document.source.slice(document.toSource(text.indexOf("/**")))).toMatch(/^\/\*\* Value/u);
    expect(checkSyntax({ ...global, text: "const local = 1;" }).problems).toEqual([]);
    expect(checkSyntax({ ...global, text: "return 1;" }).problems).toHaveLength(1);
  });

  it("reports a single visible UTF-16 position, clamping a missing closing delimiter to the draft end", () => {
    for (const input of [event, property, global]) {
      for (const text of ["}", "const a = '🟢';\nlet b = ;", "if (true) {", "const value = ("]) {
        const { problems } = checkSyntax({ ...input, original: "\r\n", text });
        const from = text === "}" ? 0 : text.endsWith(";") ? text.length - 1 : text.length;
        expect(problems).toMatchObject([{ target: "body", from, to: Math.min(text.length, from + 1), severity: "error" }]);
      }
    }
    expect(checkSyntax({ ...event, text: "await exec();" }).problems).toEqual([]);
    expect(checkSyntax({ ...property, text: "await exec();" }).problems).toHaveLength(1);
    expect(checkSyntax({ ...event, text: "}\nexport function extra() {" }).problems).toHaveLength(1);
    expect(checkSyntax({ ...property, text: "(".repeat(20000) }).problems).toHaveLength(1);
    expect(documentFor(property).toSource(0)).toBeGreaterThan(0);
  });

  it("routes hidden failures to their owners instead of underlining unrelated draft text", () => {
    const imports = [{ module: "Motor", alias: "m" }];
    for (const input of [
      { ...event, retained: "const m = 1;", imports },
      { ...event, imports: [{ module: "Motor", alias: "class" }] },
    ]) expect(checkSyntax(input).problems).toMatchObject([{ target: "imports", severity: "error" }]);
    expect(checkSyntax({ ...event, retained: "const a = ;", text: "run();" }).problems)
      .toMatchObject([{ target: "module", severity: "error" }]);
    expect(checkSyntax({ ...event, unavailable: "Source unavailable" }).problems)
      .toMatchObject([{ target: "module", severity: "error" }]);
  });
});
