import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { editScreenJson } from "../src/editor/cliBridge";
import { editScreen, type ScreenEditOperation } from "../src/editor/screenEdits";

const screens = new URL("../../examples/render-demo.deifinu/source/DemoStation/DemoPanel/Screens/", import.meta.url);
const overview = readFileSync(new URL("Overview.screen.hmi.yml", screens), "utf8");
const overviewTexts = readFileSync(new URL("Overview.screen.TextLibrary.hmi.yml", screens), "utf8");
const source = [
  "\uFEFF#Version: 2.0",
  "#DirectExport",
  "Screens:",
  "  Sample:",
  "    ObjectType: HmiScreen",
  "    Layers:",
  "      Layer_0:",
  "        ObjectType: HmiLayerPart",
  "        Items:",
  "          Button:",
  "            ObjectType: HmiButton",
  "            Left: 0 # preserve comment",
  "            Top: 7",
  "            Visible: True",
  "            Text: TextLibrary.Title",
  "            FutureProperty:",
  "              Unknown: value",
  "          Input:",
  "            ObjectType: HmiIOField",
  "            Left: 1",
  "            Top: 5",
  "            Dynamics:",
  "              Value_1:",
  "                ObjectType: HmiTagDynamic",
  "                Tag: Status",
  "                Indirect: False",
  "                Direction: biDirectional",
  "                ValueConverter: ValueConverter_8",
  "                Property: ProcessValue",
  "",
].join("\r\n");
const textLibrary = [
  "TextLibraries:",
  "  TextLibrary:",
  "    Languages:",
  "    - en-US",
  "    - pl-PL",
  "    DefaultLanguage: en-US",
  "    Entries:",
  "      Title:",
  "        ObjectType: HmiText",
  "        Text:",
  "        - | # preserved comment",
  "          Line one",
  "          Line two",
  "        - Pierwszy # untouched language",
  "",
].join("\r\n");

function apply(operations: ScreenEditOperation[]) {
  return editScreen({ source, textLibrary, batch: { screen: "Sample", operations } });
}

describe("lossless VCI screen edits", () => {
  it("keeps unchanged flow and block source and sidecars byte-for-byte identical", () => {
    expect(apply([])).toEqual({ source, textLibrary, diagnostics: [] });
    expect(editScreen({ source: overview, textLibrary: overviewTexts, batch: { screen: "Overview", operations: [] } }))
      .toEqual({ source: overview, textLibrary: overviewTexts, diagnostics: [] });
  });

  it("updates only the targeted scalar spans in screen and text library", () => {
    const result = apply([
      { op: "moveItem", item: "Button", left: 123 },
      { op: "setProperty", item: "Button", property: "Visible", value: false },
      { op: "setText", item: "Button", language: "pl-PL", text: "Start: teraz" },
      { op: "bindTag", item: "Input", property: "ProcessValue", tag: "NewStatus" },
    ]);
    expect(result.diagnostics).toEqual([]);
    expect(result.source).toBe(source.replace("Left: 0", "Left: 123").replace("Visible: True", "Visible: False")
      .replace("Tag: Status", "Tag: NewStatus"));
    expect(result.textLibrary).toBe(textLibrary.replace("- Pierwszy", '- "Start: teraz"'));
  });

  it("retains comments and neighboring languages when replacing a block scalar", () => {
    const result = apply([{ op: "setText", item: "Button", text: "Start\nnow" }]);
    expect(result.diagnostics).toEqual([]);
    expect(result.textLibrary).toBe(textLibrary.replace(
      "| # preserved comment\r\n          Line one\r\n          Line two",
      '"Start\\nnow" # preserved comment',
    ));
  });

  it("preserves scalar quoting in flow YAML and supports text sidecar sequences", () => {
    const result = editScreen({ source: overview, textLibrary: overviewTexts, batch: { screen: "Overview", operations: [
      { op: "moveItem", item: "Main surface", left: 19 },
      { op: "setText", item: "Heading", language: "pl-PL", text: "Mieszanie, teraz" },
    ] } });
    expect(result.diagnostics).toEqual([]);
    expect(result.source).toBe(overview.replace('"Left": "0"', '"Left": "19"'));
    expect(result.textLibrary).toBe(overviewTexts.replace("Stanowisko mieszania", '"Mieszanie, teraz"'));
  });

  it("rolls back both files when an operation fails and gives a stable diagnostic", () => {
    const result = apply([
      { op: "setText", item: "Button", text: "New text" },
      { op: "moveItem", item: "Input", left: 77 },
      { op: "bindTag", item: "Input", property: "Visible", tag: "NewStatus" },
    ]);
    expect(result).toMatchObject({ source, textLibrary, diagnostics: [
      { severity: "error", code: "binding_not_found", screen: "Sample", item: "Input", property: "Visible" },
    ] });
  });

  it("rejects shared text references and ambiguous names before editing", () => {
    const shared = source.replace("ObjectType: HmiIOField", "ObjectType: HmiIOField\r\n            Text: TextLibrary.Title");
    const result = editScreen({ source: shared, textLibrary, batch: { screen: "Sample", operations: [
      { op: "setText", item: "Button", text: "New text" },
    ] } });
    expect(result).toMatchObject({ source: shared, textLibrary, diagnostics: [{ code: "shared_text_reference" }] });

    const twoLayers = source + [
      "      Layer_2:",
      "        Items:",
      "          Button:",
      "            ObjectType: HmiButton",
      "            Left: 9",
    ].join("\r\n");
    expect(editScreen({ source: twoLayers, batch: { screen: "Sample", operations: [
      { op: "moveItem", item: "Button", left: 8 },
    ] } }).diagnostics).toMatchObject([{ code: "ambiguous_item" }]);
    expect(editScreen({ source: twoLayers, batch: { screen: "Sample", operations: [
      { op: "moveItem", item: "Button", layer: "Layer_2", left: 8 },
    ] } }).source).toBe(twoLayers.replace("Left: 9", "Left: 8"));
  });

  it("returns original text when repeated operations return to the original value", () => {
    const result = apply([
      { op: "moveItem", item: "Button", left: -9 },
      { op: "moveItem", item: "Button", left: 0 },
    ]);
    expect(result).toEqual({ source, textLibrary, diagnostics: [] });
  });

  it("moves centered shapes by their full bounding box and respects a previous edit of the radius", () => {
    const circle = source.replace("ObjectType: HmiButton\r\n            Left: 0 # preserve comment\r\n            Top: 7", [
      "ObjectType: HmiCircle",
      "            CenterX: 30 # preserve comment",
      "            CenterY: 37",
      "            Radius: 30",
    ].join("\r\n"));
    const result = editScreen({ source: circle, batch: { screen: "Sample", operations: [
      { op: "setProperty", item: "Button", property: "Radius", value: 40 },
      { op: "moveItem", item: "Button", left: 10, top: 20 },
    ] } });
    expect(result.diagnostics).toEqual([]);
    expect(result.source).toBe(circle.replace("CenterX: 30", "CenterX: 50").replace("CenterY: 37", "CenterY: 60")
      .replace("Radius: 30", "Radius: 40"));
  });

  it("rejects malformed agent input before making any change", () => {
    const result: unknown = JSON.parse(editScreenJson(JSON.stringify({ source, textLibrary, batch: {
      screen: "Sample", operations: [{ op: "moveItem", item: "Button", left: "10" }],
    } })));
    expect(result).toMatchObject({ source, textLibrary, diagnostics: [{ code: "invalid_operation" }] });
  });
});
