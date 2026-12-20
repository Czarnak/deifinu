import { describe, expect, it } from "vitest";
import { parse } from "yaml";
import { editScreenJson } from "../src/editor/cliBridge";
import type { SetFaceplateInterfaceOperation } from "../src/editor/faceplateInterfaceEdits";
import { editScreen, type ScreenEditResult } from "../src/editor/screenEdits";

const source = `#Version: 2.0
Screens:
  Pump:
    ObjectType: HmiScreen
    Layers:
      Layer_0:
        ObjectType: HmiLayerPart
        Items:
          Main:
            ObjectType: HmiFaceplateContainer
            ContainedType: CellFace_V_0_0_1
            Width: 320
            Height: 100
            .CustomProperties:
              ObjectType: HmiFaceplateInterfacePropertyCollection
              .Active:
                ObjectType: HmiFaceplateTagProperty
                Tag: OldActive
              .Tint:
                ObjectType: HmiFaceplateSimpleProperty
                Value: 0xFF00AA00 # keep the captured color
                DataType: Color
              .Alarm:
                ObjectType: HmiFaceplateSimpleProperty
                Value: False
                DataType: Bool
                Dynamics:
                  Alarm:
                    ObjectType: HmiTagDynamic
                    Tag: OldAlarm
                    Indirect: False
                    Direction: toTag
                    ValueConverter: ValueConverter_60
                    Property: Alarm
          Other:
            ObjectType: HmiRectangle
            Width: 20
`;

const operation = (
  interfaceName: string, assignment: SetFaceplateInterfaceOperation["assignment"],
): SetFaceplateInterfaceOperation => ({ op: "setFaceplateInterface", item: "Main", interfaceName, assignment });

describe("faceplate interface source editing", () => {
  it("uses the captured interface shape and only rebases the named scalar, structure and simple bindings", () => {
    const result = JSON.parse(editScreenJson(JSON.stringify({
      source,
      batch: { screen: "Pump", operations: [
        operation("Active", { kind: "tag", tag: "NewActive" }),
        operation("Cell", { kind: "structureTag", tag: "NewCell" }),
        operation("Alarm", { kind: "simple", dataType: "Bool", value: true, tag: "NewAlarm" }),
      ] },
    }))) as ScreenEditResult;
    expect(result.diagnostics).toEqual([]);
    expect(result.source).toContain("Tag: NewActive");
    expect(result.source).toContain(".Cell:\n                ObjectType: HmiFaceplateStructureTagProperty\n                Tag: NewCell");
    expect(result.source).toContain("Value: 0xFF00AA00 # keep the captured color");
    expect(result.source).toContain("Tag: NewAlarm");
    expect(result.source).toContain("ValueConverter: ValueConverter_60");
    expect(result.source).toContain(source.slice(source.indexOf("          Other:")));
    expect(result.faceplateBindings).toEqual([
      { item: "Main", layer: "Layer_0", faceplateType: "CellFace_V_0_0_1", interfaceName: "Active", bindingKind: "tag", tag: "NewActive" },
      { item: "Main", layer: "Layer_0", faceplateType: "CellFace_V_0_0_1", interfaceName: "Cell", bindingKind: "structureTag", tag: "NewCell" },
      { item: "Main", layer: "Layer_0", faceplateType: "CellFace_V_0_0_1", interfaceName: "Alarm", bindingKind: "simple", tag: "NewAlarm", dataType: "Bool" },
    ]);
  });

  it("adds a simple tag dynamic and edits its fallback without rewriting a flow assignment", () => {
    const flow = source.replace(
      / {14}\.Alarm:\n[\s\S]+?(?= {10}Other:)/u,
      "              .Alarm: {ObjectType: HmiFaceplateSimpleProperty, Value: 3, DataType: Int, Extra: keep}\n",
    );
    const result = editScreen({
      source: flow, batch: { screen: "Pump", operations: [
        operation("Alarm", { kind: "simple", dataType: "Int", value: 12, tag: "Readback" }),
      ] },
    });
    expect(result.diagnostics).toEqual([]);
    const output = parse(result.source) as {
      Screens: { Pump: { Layers: { Layer_0: { Items: { Main: Record<string, unknown> } } } } };
    };
    expect(output.Screens.Pump.Layers.Layer_0.Items.Main).toMatchObject({
      ".CustomProperties": { ".Alarm": {
        ObjectType: "HmiFaceplateSimpleProperty", Value: 12, DataType: "Int", Extra: "keep",
        Dynamics: { Alarm: { ObjectType: "HmiTagDynamic", Tag: "Readback", Indirect: false, Direction: "toTag", Property: "Alarm" } },
      } },
    });
    expect(result.source).toContain("Extra: keep");
  });

  it("writes a changed simple Color using the captured VCI hexadecimal form", () => {
    const result = editScreen({ source, batch: { screen: "Pump", operations: [
      operation("Tint", { kind: "simple", dataType: "Color", value: "#12345680" }),
    ] } });
    expect(result.diagnostics).toEqual([]);
    expect(result.source).toContain("0x80123456");
    expect(result.source).not.toContain("2148676694");
  });

  it("creates the typed collection on a new binding and rejects replacement of an existing different assignment kind", () => {
    const absent = source.replace(/ {12}\.CustomProperties:\n[\s\S]+?(?= {10}Other:)/u, "");
    const created = editScreen({ source: absent, batch: { screen: "Pump", operations: [
      operation("Cell", { kind: "structureTag", tag: "NewCell" }),
    ] } });
    expect(created.diagnostics).toEqual([]);
    expect(created.source).toContain("ObjectType: HmiFaceplateInterfacePropertyCollection");
    const rejected = editScreen({ source, batch: { screen: "Pump", operations: [
      operation("Active", { kind: "structureTag", tag: "NewCell" }),
    ] } });
    expect(rejected).toMatchObject({ source, diagnostics: [{ code: "unsupported_faceplate_interface" }] });
  });
});
