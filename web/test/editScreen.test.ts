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

describe("geometry edits across scalar and structural operations", () => {
  function run(fields: string, operation: ScreenEditOperation) {
    const input = `#Version: 2.0\nScreens: { Sample: { ObjectType: HmiScreen, Layers: { L: { Items: { Box: { ${fields} } } } } } }\n`;
    const result = editScreen({ source: input, batch: { screen: "Sample", operations: [operation] } });
    if (result.diagnostics.length) expect(result.source).toBe(input);
    return result;
  }

  it.each([
    [2_147_483_646, 1, undefined],
    [-2_147_483_647, -1, undefined],
    [2_147_483_647, 1, "invalid_geometry"],
    [-2_147_483_648, -1, "invalid_geometry"],
  ] as const)("checks the final Left at %i plus %i", (start, dx, code) => {
    const fields = `ObjectType: HmiRectangle, Left: "${start}", Top: 7`;
    for (const result of [
      run(fields, { op: "moveItem", item: "Box", left: start + dx }),
      run(fields, { op: "moveItemBy", item: "Box", dx, dy: 0 }),
      run(fields, { op: "setProperty", item: "Box", property: "Left", value: start + dx }),
    ]) {
      expect(result.diagnostics.map((issue) => issue.code)).toEqual(code ? [code] : []);
      if (!code) expect(result.source).toContain(`Left: "${start + dx}", Top: 7`);
    }
  });

  it.each(["Left: { Tag: Position }", "Travel: { Property: Left, Tag: Position }"])(
    "protects a bound axis and preserves numeric no-ops (%s)", (binding) => {
      const fields = `ObjectType: HmiRectangle, Left: "3.0", Dynamics: { ${binding} }`;
      for (const operation of [
        { op: "moveItem", item: "Box", left: 4 },
        { op: "moveItemBy", item: "Box", dx: 1, dy: 0 },
        { op: "setProperty", item: "Box", property: "Left", value: 4 },
      ] as const) {
        expect(run(fields, operation).diagnostics).toMatchObject([{ code: "dynamic_geometry", property: "Left" }]);
      }
      const unchanged = run(fields, { op: "moveItem", item: "Box", left: 3 });
      expect(unchanged.diagnostics).toEqual([]);
      expect(unchanged.source).toContain(fields);
    },
  );

  it("checks the computed center and uses the same centered representation for both moves", () => {
    const circle = "ObjectType: HmiCircle, CenterX: 2147483647, CenterY: 10, Radius: 10";
    expect(run(circle, { op: "moveItem", item: "Box", left: 2147483638 }).diagnostics)
      .toMatchObject([{ code: "invalid_geometry", property: "CenterX" }]);
    expect(run(circle, { op: "moveItemBy", item: "Box", dx: 1, dy: 0 }).diagnostics)
      .toMatchObject([{ code: "invalid_geometry", property: "CenterX" }]);
    const incomplete = "ObjectType: HmiEllipse, Left: 0, RadiusX: 10, RadiusY: 8";
    expect(run(incomplete, { op: "moveItem", item: "Box", left: 1 }).diagnostics)
      .toMatchObject([{ code: "property_not_found", property: "CenterX" }]);
  });

  it("preserves scalar missing-origin refusal while a structural move may add the origin", () => {
    const box = "ObjectType: HmiRectangle, Top: 9";
    expect(run(box, { op: "moveItem", item: "Box", left: 1 }).diagnostics)
      .toMatchObject([{ code: "property_not_found" }]);
    expect(run(box, { op: "moveItemBy", item: "Box", dx: 1, dy: 0 }).source).toContain("Left: 1");
  });

  it("uses the projector's decimal grammar for a staged radius", () => {
    const circle = 'ObjectType: HmiCircle, CenterX: 20, CenterY: 20, Radius: "0x10"';
    expect(run(circle, { op: "moveItem", item: "Box", left: 3 }).diagnostics)
      .toMatchObject([{ code: "invalid_geometry" }]);
  });

  it("moves circles by origin or delta and refuses fractions through both routes", () => {
    const circle = "ObjectType: HmiCircle, CenterX: 20, CenterY: 20, Radius: 10";
    const absolute = run(circle, { op: "moveItem", item: "Box", left: 13 });
    expect(absolute.source).toContain("CenterX: 23");
    expect(run(circle, { op: "moveItemBy", item: "Box", dx: 3, dy: 0 })).toEqual(absolute);
    expect(run(circle, { op: "moveItem", item: "Box", left: 1.5 }).diagnostics).toMatchObject([{ code: "invalid_geometry" }]);
    expect(run(circle, { op: "moveItemBy", item: "Box", dx: 1.5, dy: 0 }).diagnostics).toMatchObject([{ code: "invalid_operation" }]);
  });

  it("rejects a scalar endpoint with an unrepresentable span", () => {
    const line = "ObjectType: HmiLine, X1: -2147483648, X2: -1, Y1: 0, Y2: 1";
    expect(run(line, { op: "setProperty", item: "Box", property: "X2", value: 0 }).diagnostics)
      .toMatchObject([{ code: "invalid_geometry", property: "X2" }]);
  });

  it("respects resize restrictions when changing dimensions one scalar at a time", () => {
    const group = "ObjectType: HmiGroup, Width: 12, Height: 20";
    expect(run(group, { op: "setProperty", item: "Box", property: "Width", value: 10 }).diagnostics)
      .toMatchObject([{ code: "unsupported_geometry" }]);
    const line = source.replace("ObjectType: HmiButton", "ObjectType: HmiLine\r\n            Width: 5\r\n            Height: 6");
    const result = editScreen({ source: line, batch: { screen: "Sample", operations: [
      { op: "setProperty", item: "Button", property: "Width", value: 0 },
      { op: "setProperty", item: "Button", property: "Height", value: 0 },
    ] } });
    expect(result).toMatchObject({ source: line, diagnostics: [{ code: "invalid_geometry", property: "Height" }] });
  });

  it.each(["HmiButton", "HmiTrendControl", "HmiGroup"])("checks descendants before moving a group with %s", (child) => {
    const fields = `ObjectType: HmiGroup, Left: 1, Items: { Child: { ObjectType: ${child} } }`;
    for (const result of [
      run(fields, { op: "moveItem", item: "Box", left: 2 }),
      run(fields, { op: "moveItemBy", item: "Box", dx: 1, dy: 0 }),
    ]) {
      if (child === "HmiButton") expect(result.source).toContain("Left: 2");
      else expect(result.diagnostics).toMatchObject([{ code: "locked_item" }]);
    }
  });

  it.each([
    ["Left", 1.5], ["Top", true], ["CenterX", "5"], ["CenterY", 2147483648],
    ["Width", 0], ["Height", -1], ["Radius", 0], ["RadiusX", 0.5], ["RadiusY", -1],
  ] as const)("validates scalar %s before writing %s", (property, value) => {
    const fields = `ObjectType: HmiRectangle, ${property}: 7`;
    expect(run(fields, { op: "setProperty", item: "Box", property, value }).diagnostics)
      .toMatchObject([{ code: "invalid_geometry", property }]);
  });
});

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

  it("adds omitted screen properties without rewriting the retained export", () => {
    const result = apply([
      { op: "setScreenProperties", width: 900, height: 600, background: "#123456" },
      { op: "setScreenProperties", width: 901 },
    ]);
    expect(result.diagnostics).toEqual([]);
    expect(result.source).toBe(source + '    Width: 901\r\n    Height: 600\r\n    BackColor: "0xFF123456"\r\n');
    expect(result.textLibrary).toBe(textLibrary);
  });

  it("updates only root fields in a flow screen and accepts the CLI batch shape", () => {
    const result: unknown = JSON.parse(editScreenJson(JSON.stringify({
      source: overview,
      batch: { screen: "Overview", operations: [
        { op: "setScreenProperties", width: 644, background: "#AABBCC33" },
      ] },
    })));
    expect(result).toMatchObject({
      source: overview.replace(/"Width": "\d+"/u, '"Width": "644"')
        .replace(/"BackColor": "[^"]+"/u, '"BackColor": "0x33AABBCC"'),
      diagnostics: [],
    });
  });

  it.each([
    "ObjectType: HmiScreen", "? ObjectType : HmiScreen", "&Type ObjectType: HmiScreen",
  ])("adds a missing field to a flow screen without rewriting its keys (%s)", (type) => {
    const flow = `#Version: 2.0\nScreens: { Sample: { ${type}, Unknown: value } }\n`;
    const result = editScreen({ source: flow, batch: { screen: "Sample", operations: [
      { op: "setScreenProperties", height: 240 },
    ] } });
    expect(result.diagnostics).toEqual([]);
    expect(result.source).toBe(flow.replace(type, `Height: 240, ${type}`));
  });

  it.each([
    [{ width: 0 }, "invalid_screen_size"],
    [{ height: 2_147_483_648 }, "invalid_screen_size"],
    [{ background: "unknown-color" }, "invalid_screen_background"],
    [{}, "invalid_screen_properties"],
  ] as const)("rolls back earlier edits when screen properties are invalid (%s)", (fields, code) => {
    const result = apply([
      { op: "moveItem", item: "Button", left: 123 },
      { op: "setScreenProperties", ...fields },
    ]);
    expect(result).toMatchObject({ source, textLibrary, diagnostics: [{ code, screen: "Sample" }] });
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
