import { describe, expect, it } from "vitest";
import { validateExpectedScreen, verifyScreenImport } from "../src/editor/verifyScreenImport";

const header = "#Version: 2.0\n#DirectExport\n\n";
const screen = (body: string) => header + `Screens:
  Main:
    ObjectType: HmiScreen
    Width: 320
    Height: 240
${body}`;

const basic = screen(`    Layers:
      Layer_0:
        ObjectType: HmiLayerPart
        Items:
          Start:
            ObjectType: HmiButton
            Width: 28
            Top: 10
            BackColor: 0xFFFF0000
          Gauge:
            ObjectType: HmiIOField
            Left: 30
`);

const authored = screen(`    ScriptModules:
      VirtualEventModule:
        ObjectType: HmiScriptModule
        ScriptFile: Main.screen.VirtualEventModule.hmi.js
    ValueConverters:
      ValueConverter_9:
        ObjectType: HmiValueConverter
        ConditionType: Undefined
    Layers:
      Layer_0:
        ObjectType: HmiLayerPart
        Items:
          Start:
            ObjectType: HmiButton
            Text: TextLibrary.Text_1
            Font:
              ObjectType: HmiFontPart
              Description: FontLibrary.Font_8
            EventHandlers:
              EventHandler_0:
                ObjectType: HmiScriptEventHandler
                EventName: Tapped
                Type: Script
                Script: VirtualEventModule.Start_OnTapped
                ESOrigin: FunctionList
            Dynamics:
              Enabled:
                ObjectType: HmiTagDynamic
                Tag: Pump.Ready
                ValueConverter: ValueConverter_9
                Property: Enabled
`);

const text = header + `TextLibraries:
  TextLibrary:
    Languages: [en-US, pl-PL]
    DefaultLanguage: en-US
    Entries:
      Text_1:
        Text: [Start, Uruchom]
`;

const font = header + `FontDescLibraries:
  FontLibrary:
    Languages: [en-US, pl-PL]
    DefaultLanguage: en-US
    Entries:
      Font_8:
        FontDescription: [Courier New;26;0;0;0;700, Courier New;26;0;0;0;700]
`;

const body = `export async function Start_OnTapped(item) {
  Tags("Run").Write(1);
}
`;
const withCompanions = { source: authored, textLibrary: text, fontLibrary: font, eventModule: body };

function handlers(eventModule: string, tapped = "run", released?: string) {
  const release = released === undefined ? "" : `
      EventHandler_5:
        EventName: Released
        Script: VirtualEventModule.${released}`;
  return {
    source: screen(`    EventHandlers:
      EventHandler_4:
        EventName: Tapped
        Script: VirtualEventModule.${tapped}${release}
`),
    eventModule,
  };
}

describe("renumbered event exports", () => {
  const recursive = (name: string, call: string) => `export function ${name}(n) { return n && ${call}(n-1) }`;
  const helper = (name: string, call: string) => `export function ${name}() {} function helper() { ${call}() }`;

  it.each([["a recursive call", recursive], ["a helper call", helper]] as const)(
    "accepts an updated reference and rejects a stale one in %s", (_, script) => {
      const original = handlers(script("run", "run"));
      const updated = handlers(script("run1", "run1"), "run1");
      const stale = handlers(script("run1", "run"), "run1");
      for (const [other, equal] of [[updated, true], [stale, false]] as const) {
        expect.soft(verifyScreenImport(original, other).equal).toBe(equal);
        expect.soft(verifyScreenImport(other, original).equal).toBe(equal);
      }
    });

  it("distinguishes a bound call from a shadowed parameter, even when the new name captures the call", () => {
    const original = handlers("export function run() {} function helper(run) { run() }");
    const shadow = handlers("export function run1() {} function helper(run) { run() }", "run1");
    const captured = handlers("export function run1() {} function helper(run) { run1() }", "run1");
    expect(verifyScreenImport(original, shadow).equal).toBe(true);
    expect(verifyScreenImport(original, captured).equal).toBe(false);
    expect(verifyScreenImport(handlers("export function run() {} function helper(run1) { run() }"),
      handlers("export function run1() {} function helper(run1) { run1() }", "run1")).equal).toBe(false);
  });

  it("keeps a shared export shared and follows calls between multiple exports by binding", () => {
    const shared = handlers("export function run() {}", "run", "run");
    const split = handlers("export function run1() {} export function stop1() {}", "run1", "stop1");
    expect.soft(verifyScreenImport(shared, handlers("export function run1() {}", "run1", "run1")).equal).toBe(true);
    expect.soft(verifyScreenImport(shared, split).equal).toBe(false);
    expect.soft(verifyScreenImport(split, shared).equal).toBe(false);
    const original = handlers("export function run(){stop()} export function stop(){}", "run", "stop");
    const updated = handlers("export function stop1(){} export function run1(){stop1()}", "run1", "stop1");
    expect.soft(verifyScreenImport(original, updated).equal).toBe(true);
    expect.soft(verifyScreenImport(updated, original).equal).toBe(true);
    expect.soft(verifyScreenImport(original, { ...updated, eventModule: updated.eventModule.replace("{stop1()", "{run1()") }).equal)
      .toBe(false);
  });

  it.each([
    ["literal", "return 'run'", "return 'run1'"],
    ["overflowing number", "return 1e500", "return null"],
    ["shorthand", "return {run}", "return {run1}"],
    ["observed name", "return run.name", "return run1.name"],
    ["indirect observation", "const f = run; return f.name", "const f = run1; return f.name"],
    ["eval", "return eval('run()')", "return eval('run()')"],
    ["computed access", "return globalThis[key]()", "return globalThis[key]()"],
    ["changed behavior", "return 1", "return 2"],
  ])("does not erase %s during a rename", (_, before, after) => {
    const original = handlers(`export function run() { ${before} }`);
    const renamed = handlers(`export function run1() { ${after} }`, "run1");
    expect(verifyScreenImport(original, renamed).equal).toBe(false);
    expect(verifyScreenImport(renamed, original).equal).toBe(false);
  });

  it("isolates module namespaces and ignores unrelated local names and ordinary property keys", () => {
    const pair = handlers("export function run(){ run() } function helper(){ { const run = 1; return obj.run + run } }");
    const original = { ...pair, source: pair.source + `    Dynamics:
      Visibility:
        Property: Visible
        Script: VirtualTriggerModule.run
`, triggerModule: "export function run() { return run() }" };
    const renamed = { ...original, source: original.source.replace("VirtualEventModule.run", "VirtualEventModule.run1"),
      eventModule: pair.eventModule.replaceAll("run()", "run1()") };
    expect(verifyScreenImport(original, renamed).equal).toBe(true);
    expect(verifyScreenImport(original, { ...renamed, triggerModule: "export function run() { return run1() }" }).equal).toBe(false);
  });

  it("validates the expected package alone and rejects ambiguous bindings without executing code", () => {
    const original = handlers("throw Error('must never run'); export function run() {}", "run", "run");
    expect(validateExpectedScreen(original)).toEqual({ screen: "Main", equal: true, differences: [] });
    const duplicate = { ...original, source: original.source.replace("Released", "Tapped") };
    for (const invalid of [duplicate, { ...original, eventModule: "" }]) {
      expect(validateExpectedScreen(invalid).differences).toContainEqual(
        expect.objectContaining({ code: "expected_verification_unavailable" }));
      expect(verifyScreenImport(invalid, invalid).equal).toBe(false);
    }
  });

  it.each(["VirtualEventModule.", "VirtualTriggerModule", "", "null", "{}", "[]"])(
    "refuses a malformed script binding %j even against itself", (script) => {
      const source = handlers("").source.replace("VirtualEventModule.run", script);
      expect(validateExpectedScreen({ source }).differences)
        .toContainEqual(expect.objectContaining({ code: "expected_verification_unavailable" }));
      expect(verifyScreenImport({ source }, { source }).equal).toBe(false);
    });
});

describe("semantic SIMATIC SD import verification", () => {
  it("equates measured case and color spelling changes in basic control readback", () => {
    const source = screen(`    Layers:
      Layer_0:
        ObjectType: HmiLayerPart
        Items:
          Switch:
            ObjectType: HmiToggleSwitch
            IsAlternateState: true
            AlternateBackColor: '#2e8b57'
          Bar:
            ObjectType: HmiBar
            ScaleForeColor: '#191970'
            Thresholds:
              Maximum_1:
                ObjectType: HmiThresholdPart
                Enable: false
          Slider:
            ObjectType: HmiSlider
            ShowValue: true
            ThumbBackColor: '#4682b4'
          Options:
            ObjectType: HmiCheckBoxGroup
            SelectionItems:
              SelectionItems_0:
                ObjectType: HmiSelectionItemPart
                IsSelected: true
          Clock:
            ObjectType: HmiClock
            ShowDate: true
            ShowSeconds: false
            DialBackColor: '#f5f5dc'
`);
    const actual = source.replaceAll(": true", ": True").replaceAll(": false", ": False")
      .replace("'#2e8b57'", "SeaGreen").replace("'#191970'", "MidnightBlue")
      .replace("'#4682b4'", "SteelBlue").replace("'#f5f5dc'", "Beige");
    expect(verifyScreenImport({ source }, { source: actual }).equal).toBe(true);
    expect(verifyScreenImport({ source }, { source: actual.replace("IsSelected: True", "IsSelected: False") }).equal).toBe(false);
  });

  it("ignores mapping ordering, measured equivalent colour spellings and new empty layers", () => {
    const reexport = screen(`    Layers:
      Layer_5:
        ObjectType: HmiLayerPart
      Layer_0:
        Items:
          Gauge:
            Left: 30
            ObjectType: HmiIOField
          Start:
            ObjectType: HmiButton
            BackColor: Red
            Top: 10.0
            Width: 28
        ObjectType: HmiLayerPart
`);
    expect(verifyScreenImport({ source: basic }, { source: reexport })).toEqual({ screen: "Main", equal: true, differences: [] });
  });

  it("resolves renumbered generated references and maps language positions by label", () => {
    const result = verifyScreenImport(withCompanions, {
      source: authored.replaceAll("ValueConverter_9", "ValueConverter_4").replace("EventHandler_0", "EventHandler_6")
        .replace("Start_OnTapped", "Start_OnTapped1").replace("Text_1", "Text_5").replace("Font_8", "Font_2")
        .replace("Main.screen.VirtualEventModule.hmi.js", "Export.screen.VirtualEventModule.hmi.js"),
      sourceStem: "Export",
      eventModule: "export async function Start_OnTapped1 (item) {\n\nTags('Run').Write(0x1)\n}\n",
      textLibrary: text.replace("Text_1", "Text_5").replace("[en-US, pl-PL]", "[pl-PL, en-US]")
        .replace("[Start, Uruchom]", "[Uruchom, Start]"),
      fontLibrary: font.replace("Font_8", "Font_2"),
    });
    expect(result.differences).toEqual([]);
    expect(result.equal).toBe(true);
  });

  it("reports additional translations even when their new language slot is empty", () => {
    for (const translation of ["", "Starten"]) {
      const textLibrary = text.replace("[en-US, pl-PL]", "[en-US, pl-PL, de-DE]")
        .replace("[Start, Uruchom]", `[Start, Uruchom, ${JSON.stringify(translation)}]`);
      const result = verifyScreenImport(withCompanions, { ...withCompanions, textLibrary });
      expect(result.equal).toBe(false);
      expect(result.differences).toContainEqual(expect.objectContaining({
        code: "text_added", item: "Start", property: "Text", language: "de-DE", actual: translation,
      }));
    }
  });

  it("reports a reordered overlapping pair without treating all YAML map order as semantic", () => {
    const first = "          One:\n            ObjectType: HmiRectangle\n            Width: 70\n            Height: 40\n";
    const second = "          Two:\n            ObjectType: HmiRectangle\n            Left: 20\n            Width: 70\n            Height: 40\n";
    const layer = "    Layers:\n      Layer_0:\n        ObjectType: HmiLayerPart\n        Items:\n";
    const result = verifyScreenImport({ source: screen(layer + first + second) }, { source: screen(layer + second + first) });
    expect(result.differences.map(({ code }) => code)).toEqual(["stacking_order_changed"]);
  });

  it("requires a script declaration to refer to the parsed companion", () => {
    const changed = { ...withCompanions, source: authored.replace("Main.screen.VirtualEventModule.hmi.js", "Other.screen.VirtualEventModule.hmi.js") };
    expect(verifyScreenImport(withCompanions, changed).differences).toContainEqual(expect.objectContaining({
      code: "actual_verification_unavailable", path: "VirtualEventModule",
    }));
  });

  it("ignores only the valid empty trigger module that TIA generates during import", () => {
    const source = authored.replace("    ScriptModules:\n", `    ScriptModules:
      VirtualTriggerModule:
        ObjectType: HmiScriptModule
        ScriptFile: Main.screen.VirtualTriggerModule.hmi.js
`);
    const actual = { ...withCompanions, source, triggerModule: "// Insert definitions for script dynamizations here\n" };

    expect(verifyScreenImport(withCompanions, actual).equal).toBe(true);
    expect(verifyScreenImport(withCompanions, { ...actual, triggerModule: "export function Trigger() {}" }).equal).toBe(false);
    expect(verifyScreenImport(withCompanions, { ...withCompanions, source }).equal).toBe(false);
    expect(verifyScreenImport(withCompanions, {
      ...actual,
      source: source.replace("ScriptFile: Main.screen.VirtualTriggerModule.hmi.js", "ScriptFile: Other.screen.VirtualTriggerModule.hmi.js"),
    }).equal).toBe(false);
    expect(verifyScreenImport(withCompanions, {
      ...actual,
      source: source.replace("ScriptFile: Main.screen.VirtualTriggerModule.hmi.js", "ScriptFile: Main.screen.VirtualTriggerModule.hmi.js\n        CustomProperty: true"),
    }).equal).toBe(false);
    expect(verifyScreenImport(withCompanions, {
      ...actual,
      source: source.replace("Script: VirtualEventModule.Start_OnTapped", "Script: VirtualTriggerModule.Missing"),
    }).differences).toContainEqual(expect.objectContaining({ code: "actual_verification_unavailable" }));
  });

  it("keeps structured tag paths as identifiers even when they resemble text-library references", () => {
    const previous = authored.replace("Pump.Ready", "TextLibrary.Text_1");
    const changed = authored.replace("Pump.Ready", "TextLibrary.Text_2");
    const sampleLibrary = text + "      Text_2:\n        Text: [Start, Uruchom]\n";
    const result = verifyScreenImport({ ...withCompanions, source: previous, textLibrary: sampleLibrary },
      { ...withCompanions, source: changed, textLibrary: sampleLibrary });
    expect(result.differences).toContainEqual(expect.objectContaining({ code: "binding_changed", item: "Start" }));
  });

  it("identifies changed localized values, direct tag binding and event behavior", () => {
    const result = verifyScreenImport(withCompanions, {
      ...withCompanions,
      source: authored.replace("Pump.Ready", "Pump.Fault"),
      textLibrary: text.replace("Uruchom", "Praca"),
      fontLibrary: font.replaceAll(";26;", ";25;"),
      eventModule: body.replace("Write(1)", "Write(0)"),
    });
    expect(result.equal).toBe(false);
    expect(result.differences).toEqual(expect.arrayContaining([
      expect.objectContaining({ code: "text_changed", item: "Start", property: "Text", language: "pl-PL", expected: "Uruchom", actual: "Praca" }),
      expect.objectContaining({ code: "font_changed", item: "Start", language: "en-US" }),
      expect.objectContaining({ code: "binding_changed", item: "Start", property: "Enabled", expected: "Pump.Ready", actual: "Pump.Fault" }),
      expect.objectContaining({ code: "event_changed", item: "Start", property: "Tapped" }),
    ]));
    expect(JSON.stringify(result.differences)).not.toContain('"type":"CallExpression"');
  });

  it("names a lost nested group and all its lost descendants", () => {
    const nested = screen(`    Layers:
      Layer_0:
        ObjectType: HmiLayerPart
        Items:
          Outer:
            ObjectType: HmiGroup
            Items:
              Inner:
                ObjectType: HmiGroup
                Items:
                  FrontHit:
                    ObjectType: HmiButton
                  FrontMark:
                    ObjectType: HmiRectangle
`);
    const actual = nested.slice(0, nested.indexOf("            Items:\n              Inner:"));
    const differences = verifyScreenImport({ source: nested }, { source: actual }).differences;
    expect(differences.filter((difference) => difference.code === "object_missing").map(({ item }) => item))
      .toEqual(["Inner", "FrontHit", "FrontMark"]);
  });

  it("distinguishes coordinate, object identity, and lost handlers from mapping noise", () => {
    const source = authored.replace("            Text:", "            Left: 12\n            Text:");
    const actual = source.replace("Left: 12", "Left: 18").replace(/ {12}EventHandlers:\n[\s\S]+?(?= {12}Dynamics:)/u, "");
    expect(verifyScreenImport({ ...withCompanions, source }, { ...withCompanions, source: actual }).differences)
      .toEqual(expect.arrayContaining([
        expect.objectContaining({ code: "property_changed", item: "Start", property: "Left", expected: 12, actual: 18 }),
        expect.objectContaining({ code: "event_missing", item: "Start", property: "Tapped" }),
      ]));
    const renamed = actual.replace("          Start:", "          Start_1:");
    expect(verifyScreenImport({ ...withCompanions, source }, { ...withCompanions, source: renamed }).differences)
      .toEqual(expect.arrayContaining([
        expect.objectContaining({ code: "object_missing", item: "Start" }),
        expect.objectContaining({ code: "object_added", item: "Start_1" }),
      ]));
  });

  it("guards unverified packages instead of accepting equal unresolved references", () => {
    expect(verifyScreenImport(withCompanions, null)).toMatchObject({ equal: false, differences: [{ code: "screen_missing" }] });
    expect(verifyScreenImport({ source: basic }, { source: "Screens: []" }).differences)
      .toContainEqual(expect.objectContaining({ code: "actual_verification_unavailable", path: "Screens" }));
    const missing = { source: authored, eventModule: body };
    expect(verifyScreenImport(missing, missing).differences).toEqual(expect.arrayContaining([
      expect.objectContaining({ code: "expected_verification_unavailable", path: "Screen.Layers.Layer_0.Items.Start.Text" }),
      expect.objectContaining({ code: "actual_verification_unavailable", path: "Screen.Layers.Layer_0.Items.Start.Text" }),
    ]));
  });

  it("compares trigger bodies and preserves JavaScript semantics observable by tagged templates", () => {
    const premise = screen(`    ScriptModules:
      VirtualTriggerModule:
        ObjectType: HmiScriptModule
        ScriptFile: Main.screen.VirtualTriggerModule.hmi.js
    Layers:
      Layer_0:
        ObjectType: HmiLayerPart
        Items:
          Start:
            ObjectType: HmiButton
            Dynamics:
              Enabled:
                ObjectType: HmiScriptDynamic
                Script: VirtualTriggerModule.Enabled_Trigger
                Property: Enabled
`);
    const trigger = "export function Enabled_Trigger(item) { return Tags(String.raw`\\x41`).Read(); }";
    const changed = trigger.replace("\\x41", "A");
    expect(verifyScreenImport({ source: premise, triggerModule: trigger }, { source: premise, triggerModule: changed }).differences)
      .toEqual([expect.objectContaining({ code: "binding_changed", path: "Screen.Layers.Layer_0.Items.Start.Dynamics.Enabled[0].Script" })]);
  });

  it("detects edits to module globals used by otherwise unchanged handlers", () => {
    const expected = { ...withCompanions, eventModule: `const setting = 1;\n${body}` };
    const actual = { ...expected, eventModule: `const setting = 2;\n${body}` };
    expect(verifyScreenImport(expected, actual).differences)
      .toEqual([{ code: "script_module_changed", path: "VirtualEventModule", message: "The JavaScript outside the compared handlers changed." }]);
  });
});
