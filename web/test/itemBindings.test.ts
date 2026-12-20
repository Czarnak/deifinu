import { describe, expect, it } from "vitest";
import { editScreenJson } from "../src/editor/cliBridge";
import type { ItemBinding, SetItemBindingOperation } from "../src/editor/itemBindings";
import { projectVciScreen } from "../src/editor/projection";
import { editScreen } from "../src/editor/screenEdits";

function project(source: string) {
  return projectVciScreen({ sourcePath: "Screens/Demo.screen.hmi.yml", source });
}

function screen(items: Readonly<Record<string, string>>, converters?: string): string {
  return [
    "#Version: 2.0", "Screens:", "  Demo:", "    ObjectType: HmiScreen",
    ...(converters ? ["    ValueConverters:", ...converters.split("\n").map((line) => "      " + line)] : []),
    "    Layers:", "      Layer_0:", "        ObjectType: HmiLayerPart", "        Items:",
    ...Object.entries(items).flatMap(([name, fields]) => [
      `          ${name}:`, ...fields.split("\n").map((line) => "            " + line),
    ]),
    "",
  ].join("\n");
}

function set(property: string, binding: ItemBinding, item = "Target"): SetItemBindingOperation {
  return { op: "setItemBinding", item, layer: "Layer_0", property, binding };
}

function edit(source: string, ...operations: SetItemBindingOperation[]) {
  return editScreen({ source, batch: { screen: "Demo", operations } });
}

describe("VCI item binding edits", () => {
  it("creates a direct tag with the native stub converter from a CLI batch", () => {
    const source = screen({ Target: "ObjectType: HmiIOField\nWidth: 140\nHeight: 40\nFuture: retain" });
    const result = JSON.parse(editScreenJson(JSON.stringify({
      source, batch: { screen: "Demo", operations: [set("ProcessValue", { kind: "tag", tag: "Measurements[1].Current" })] },
    }))) as { source: string; diagnostics: unknown[] };
    expect(result.diagnostics).toEqual([]);
    const { root } = project(result.source);
    expect(root.properties.ValueConverters).toEqual({
      ValueConverter: { ObjectType: "HmiValueConverter", ConditionType: "Undefined" },
    });
    expect(root.children[0]?.children[0]?.properties).toMatchObject({
      Future: "retain", Dynamics: { ProcessValue: {
        ObjectType: "HmiTagDynamic", Tag: "Measurements[1].Current", Indirect: false,
        Direction: "biDirectional", ValueConverter: "ValueConverter", Property: "ProcessValue",
      } },
    });
    expect(edit(result.source, set("ProcessValue", { kind: "tag", tag: "Measurements[1].Current" })).source)
      .toBe(result.source);
  });

  it("allocates a private finite-range converter without modifying or capturing other references", () => {
    const fields = (converter: string) => [
      "ObjectType: HmiRectangle", "BackColor: Gray # static", "Width: 140", "Height: 42", "Dynamics:", "  BackColor:",
      "    ObjectType: HmiTagDynamic", "    Tag: Old", "    Indirect: False", "    Direction: toTag",
      `    ValueConverter: ${converter}`, "    Property: BackColor", "    Future: preserve this",
    ].join("\n");
    const originalConverter = "ValueConverter:\n  ObjectType: HmiValueConverter\n  ConditionType: Undefined\n  Future: retain";
    const source = screen({ Target: fields("ValueConverter"), Shared: fields("ValueConverter"), Dangling: fields("ValueConverter_1") }, originalConverter);
    const operation = set("BackColor", {
      kind: "range", tag: "Measure", inputType: "LReal", rows: [{ from: 1.25, to: 5.5, value: "#00AA00" }], fallback: "#777788",
    });
    const result = edit(source, operation);
    expect(result.diagnostics).toEqual([]);
    const { root } = project(result.source);
    const [target, shared, dangling] = root.children[0]?.children ?? [];
    expect(target?.properties).toMatchObject({
      BackColor: "0xFF777788", Dynamics: { BackColor: {
        Tag: "Measure", ValueConverter: "ValueConverter_2", Future: "preserve this",
      } },
    });
    expect(shared?.properties.Dynamics).toMatchObject({ BackColor: { Tag: "Old", ValueConverter: "ValueConverter" } });
    expect(dangling?.properties.Dynamics).toMatchObject({ BackColor: { Tag: "Old", ValueConverter: "ValueConverter_1" } });
    expect(root.properties.ValueConverters).toMatchObject({
      ValueConverter: { ConditionType: "Undefined", Future: "retain" },
      ValueConverter_2: {
        ConditionType: "Range", "Default AS Color": "0xFF777788", Entries: { Entry_0: {
          ObjectType: "HmiRangeValueConverterEntry", RangeType: "Range",
          "From AS LReal": "1.25", "To AS LReal": "5.5", "Value AS Color": "0xFF00AA00",
        } },
      },
    });
    expect(result.source).toContain('BackColor: "0xFF777788" # static');
    expect(edit(result.source, operation).source).toBe(result.source);
  });

  it("emits signed-value-safe bit patterns and typed boolean fallback", () => {
    const source = screen({ Target: "ObjectType: HmiRectangle\nWidth: 50\nHeight: 30" });
    const result = edit(source, set("Visible", { kind: "bit", tag: "Flags", bit: 31, off: false, on: true, fallback: true }));
    expect(result.diagnostics).toEqual([]);
    const { root } = project(result.source);
    expect(root.children[0]?.children[0]?.properties.Visible).toBe(true);
    expect(root.properties.ValueConverters).toMatchObject({ ValueConverter: {
      ConditionType: "SingleBit", "Default AS Bool": true, Entries: {
        Entry_0: { ObjectType: "HmiBitValueConverterEntry", ConditionPattern: `b0${"X".repeat(31)}`, "Value AS Bool": false },
        Entry_1: { ConditionPattern: `b1${"X".repeat(31)}`, "Value AS Bool": true },
      },
    } });
  });

  it("uses the distinct native shapes for existing text and graphic lists", () => {
    const source = screen({
      Text: "ObjectType: HmiSymbolicIOField\nIOFieldType: Output\nWidth: 80\nHeight: 25",
      Picture: "ObjectType: HmiGraphicView\nWidth: 80\nHeight: 25",
    });
    const result = edit(source,
      set("ProcessValue", { kind: "textList", list: "@Default.AlarmText", tag: "AlarmId" }, "Text"),
      set("Graphic", { kind: "graphicList", list: "@Default.AlarmIcons", tag: "AlarmId" }, "Picture"));
    expect(result.diagnostics).toEqual([]);
    const [text, picture] = project(result.source).root.children[0]?.children ?? [];
    expect(text?.properties).toMatchObject({ ResourceList: "@Default.AlarmText", Dynamics: {
      ProcessValue: { ObjectType: "HmiTagDynamic", Tag: "AlarmId", ValueConverter: "ValueConverter", Property: "ProcessValue" },
    } });
    expect(picture?.properties.Dynamics).toEqual({
      Graphic: { ObjectType: "HmiResourceListDynamic", Tag: "AlarmId", Property: "Graphic", ResourceList: "@Default.AlarmIcons" },
    });
  });

  it("adds a binding and converter without reserializing an existing flow-form screen", () => {
    const source = '#Version: 2.0\n{ Screens: { Demo: { ObjectType: HmiScreen, Layers: { Layer_0: { ObjectType: HmiLayerPart, Items: { Target: { ObjectType: HmiIOField, Future: retained } } } } } } }\n';
    const result = edit(source, set("ProcessValue", { kind: "tag", tag: "Signal" }));
    expect(result.diagnostics).toEqual([]);
    expect(project(result.source).root.children[0]?.children[0]?.properties).toMatchObject({
      Future: "retained", Dynamics: { ProcessValue: { Tag: "Signal", ValueConverter: "ValueConverter" } },
    });
  });

  it("rolls back invalid range and occupied expression dynamics without rewriting the file", () => {
    const source = screen({ Target: [
      "ObjectType: HmiRectangle", "Width: 50", "Height: 30", "Dynamics:", "  BackColor:",
      "    ObjectType: HmiExpressionDynamic", "    Expression: CurrentValue", "    Property: BackColor",
    ].join("\n") });
    expect(edit(source, set("BackColor", { kind: "range", tag: "Signal", inputType: "DInt",
      rows: [{ from: 1, to: 3, value: "Red" }], fallback: "Black" }))).toMatchObject({
      source, diagnostics: [{ code: "unsupported_binding" }],
    });
    expect(edit(source, set("BorderColor", { kind: "range", tag: "Signal", inputType: "DInt",
      rows: [{ from: 1, to: 3.2, value: "Red" }], fallback: "Black" }))).toMatchObject({
      source, diagnostics: [{ code: "invalid_binding_range" }],
    });
  });

  it("rejects overlapping inclusive ranges and keeps the author's order for disjoint ranges", () => {
    const source = screen({ Target: "ObjectType: HmiRectangle\nWidth: 50\nHeight: 30" });
    const sharedRange = { kind: "range", tag: "Signal", inputType: "DInt", fallback: "Black" } as const;
    const overlapping = edit(source, set("BackColor", {
      ...sharedRange, rows: [{ from: 4, to: 7, value: "Red" }, { from: 0, to: 4, value: "Blue" }],
    }));
    expect(overlapping).toMatchObject({ source, diagnostics: [{ code: "overlapping_binding_ranges" }] });

    const valid = edit(source, set("BackColor", {
      ...sharedRange, rows: [{ from: 4, to: 7, value: "Red" }, { from: 0, to: 3, value: "Blue" }],
    }));
    expect(valid.diagnostics).toEqual([]);
    expect(project(valid.source).root.properties.ValueConverters).toMatchObject({
      ValueConverter: { Entries: { Entry_0: { "From AS DInt": 4 }, Entry_1: { "From AS DInt": 0 } } },
    });
  });
});
