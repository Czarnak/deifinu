import { describe, expect, it } from "vitest";
import { projectVciScreen } from "../src/editor/projection";

const sourcePath = "PC/Runtime/Screens/Test.screen.hmi.yml";

describe("VCI screen projection", () => {
  it("keeps edition-sensitive property and reference values while applying parent geometry", () => {
    const view = projectVciScreen({ sourcePath, source: `#Version: 2.0
Screens:
  Test:
    Width: 100
    Height: 200
    Layers:
      Main:
        Items:
          Group:
            ObjectType: HmiGroup
            Left: 10
            Top: 20
            Width: 40
            Height: 20
            Visible: FaLsE
            Items:
              Button:
                ObjectType: HmiButton
                Left: 3
                Top: 4
                Width: 5
                Height: 6
                Value: '0123'
                Exact: 9007199254740992
                Canonical: 9007199254740991
                Raw:
                  Tag: True
                  ResourceList: null
                  UndefinedValue: null
                  Enabled: TRUE
                  __proto__: internal
                Text: TextLibrary.Title
` });
    const button = view.root.children[0]?.children[0]?.children[0];
    expect(view.diagnostics).toEqual([]);
    expect(button).toMatchObject({
      id: "4", visible: false, geometry: { kind: "box", x: 13, y: 24, width: 5, height: 6, points: null },
      properties: { Value: "0123", Exact: "9007199254740992", Canonical: 9007199254740991, Text: "TextLibrary.Title" },
    });
    expect(button?.properties.Raw).toEqual(JSON.parse('{"Tag":"True","ResourceList":"null","UndefinedValue":null,"Enabled":true,"__proto__":"internal"}'));
  });

  it("rotates around an absolute center and computes the dimensions from transformed bounds", () => {
    const view = projectVciScreen({ sourcePath, source: `#Version: 2.0
#DirectExport
Screens:
  Test:
    Layers:
      Main:
        Items:
          Beam:
            ObjectType: HmiLine
            Left: 5
            Top: 4
            X1: 0
            Y1: 0
            X2: 10
            Y2: 0
            RotationAngle: 90
            RotationCenterPlacement: AbsoluteToContainer
            RotationCenterX: 5
            RotationCenterY: 4
` });
    const beam = view.root.children[0]?.children[0];
    expect(beam?.geometry?.kind).toBe("line");
    expect(beam?.geometry?.points?.[0]?.x).toBeCloseTo(5);
    expect(beam?.geometry?.points?.[0]?.y).toBeCloseTo(4);
    expect(beam?.geometry?.points?.[1]?.y).toBeCloseTo(14);
    expect(view.width).toBeCloseTo(5);
    expect(view.height).toBeCloseTo(14);
    expect(view.diagnostics).toEqual([
      "Screen width is missing or invalid. The wireframe uses object bounds.",
      "Screen height is missing or invalid. The wireframe uses object bounds.",
    ]);
  });

  it("reports missing companions and keeps unresolved faceplates drawable", () => {
    const view = projectVciScreen({
      sourcePath,
      source: `#Version: 2.0
Screens:
  Test:
    Width: 100
    Height: 100
    ScriptModules:
      VirtualEventModule: {}
    Layers:
      Main:
        Items:
          Faceplate:
            ObjectType: HmiFaceplateContainer
            Width: 25
            Height: 30
            ContainedType: Pump_V_1_0_0
            Text: TextLibrary.Absent
`,
      companions: { textLibrary: "#Version: 2.0\nTextLibraries: { TextLibrary: { Entries: {} } }" },
    });
    expect(view.root.children[0]?.children[0]).toMatchObject({
      faceplate: { status: "missing", path: null, contentHash: null },
      geometry: { kind: "box", width: 25, height: 30 },
    });
    expect(view.diagnostics).toEqual([
      "1 referenced entries are missing from TextLibrary.", "Missing the VirtualEventModule companion.",
    ]);
  });

  it("rejects aliases and requires a single named screen in the declared format", () => {
    expect(() => projectVciScreen({ sourcePath, source: "#Version: 2.0\nScreens: { First: &shared {}, Second: *shared }" }))
      .toThrow("YAML aliases are unsupported.");
    expect(() => projectVciScreen({ sourcePath, source: "#Version: 2.0\nScreens: { A: {}, B: {} }" }))
      .toThrow("Expected one named screen");
    expect(() => projectVciScreen({ sourcePath, source: "#Version: 3.0\nScreens: { A: {} }" }))
      .toThrow("Expected the SIMATIC SD header #Version: 2.0.");
  });
});
