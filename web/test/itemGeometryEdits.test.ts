import { isMap } from "yaml";
import { describe, expect, it } from "vitest";
import { editItemGeometry, type ItemGeometryOperation } from "../src/editor/itemGeometryEdits";
import { projectVciScreen } from "../src/editor/projection";
import { editScreen } from "../src/editor/screenEdits";
import { sourceDocument } from "../src/editor/sourcePatches";
import { StructuralYaml } from "../src/editor/structuralYaml";

function edit(source: string, operation: ItemGeometryOperation): string {
  const { contents } = sourceDocument(source);
  if (!isMap(contents)) throw new Error("Expected an object mapping");
  return editItemGeometry(new StructuralYaml(source), contents, String(contents.get("ObjectType")), operation);
}

describe("VCI item geometry", () => {
  it("adds a missing origin on move without changing point arrays or comments", () => {
    const source = [
      "\uFEFF#Version: 2.0", "ObjectType: HmiPolyline", 'Top: "3" # retain', "Points:",
      '  - "-4,10" # first point', '  - "0,30"', '  - "4,20"', "Unknown: value", "",
    ].join("\r\n");
    const moved = edit(source, { op: "moveItemBy", item: "Track", dx: -2, dy: 5 });
    expect(moved).toBe(source.replace('"3" # retain', '"8" # retain') + "Left: -2\r\n");
  });

  it("resizes flow-form boxes while preserving comments and quote style", () => {
    const source = '{ ObjectType: HmiButton, Top: 7, Width: "30", Height: 20, Unknown: value } # keep\n';
    const resized = edit(source, { op: "resizeItem", item: "Start", width: 40, height: 25, dx: 4, dy: -2 });
    expect(resized).toBe('{ Left: 4, ObjectType: HmiButton, Top: 5, Width: "40", Height: 25, Unknown: value } # keep\n');
  });

  it("resizes a centered arc around the requested bounding origin", () => {
    const source = [
      "ObjectType: HmiEllipticalArc", "CenterX: 25", "CenterY: 40", "RadiusX: 10",
      "RadiusY: 20", "StartAngle: 30", "AngleRange: 90 # keep", "",
    ].join("\n");
    const resized = edit(source, { op: "resizeItem", item: "Arc", width: 40, height: 30, dx: -2, dy: 4 });
    expect(resized).toBe(source.replace("CenterX: 25", "CenterX: 33").replace("CenterY: 40", "CenterY: 39")
      .replace("RadiusX: 10", "RadiusX: 20").replace("RadiusY: 20", "RadiusY: 15"));
  });

  it("rescales line endpoints, including a zero-span source axis", () => {
    const source = "ObjectType: HmiLine\nLeft: -5\nTop: 3\nWidth: 10\nHeight: 0\nX1: -10\nX2: 0\n";
    const resized = edit(source, { op: "resizeItem", item: "Wire", width: 20, height: 8, dx: -2, dy: 4 });
    expect(resized).toBe("ObjectType: HmiLine\nLeft: -7\nTop: 7\nWidth: 20\nHeight: 8\nX1: -10\nX2: 10\nY2: 8\n");
  });

  it("rescales polygon points relative to their minimum coordinates and retains unchanged point spellings", () => {
    const source = [
      "ObjectType: HmiPolygon", "Width: 8", "Height: 20", "Points:",
      '  - "-4,10" # min', '  - "0,30" # high', '  - "4,20"', "",
    ].join("\n");
    const resized = edit(source, { op: "resizeItem", item: "Area", width: 16, height: 10 });
    expect(resized).toBe(source.replace("Width: 8", "Width: 16").replace("Height: 20", "Height: 10")
      .replace('"0,30"', '"4,20"').replace('"4,20"\n', '"12,15"\n'));
  });

  it("rejects invalid argument sizes and changes to dynamically controlled fields", () => {
    const circle = "ObjectType: HmiCircle\nCenterX: 20\nCenterY: 20\nRadius: 10\n";
    expect(() => edit(circle, { op: "resizeItem", item: "Lamp", width: 30, height: 20 })).toThrow(/equal/);
    expect(() => edit(circle, { op: "resizeItem", item: "Lamp", width: 21, height: 21 })).toThrow(/even/);
    const rightEdge = "ObjectType: HmiButton\nLeft: 2147483647\n";
    expect(() => edit(rightEdge, { op: "moveItemBy", item: "Start", dx: 1, dy: 0 })).toThrow(/coordinate range/);
    const dynamic = [
      "ObjectType: HmiButton", "Left: 7", "Dynamics:", "  Travel:", "    Property: Left",
      "    ObjectType: HmiTagDynamic", "    Tag: Position", "",
    ].join("\n");
    expect(() => edit(dynamic, { op: "moveItemBy", item: "Start", dx: 1, dy: 0 })).toThrow(/dynamic binding/);
  });

  it("keeps a placeholder control's source coordinates unchanged", () => {
    const source = "ObjectType: HmiTrendControl\nLeft: 20\nTop: 30\n";
    expect(() => edit(source, { op: "moveItemBy", item: "Trend", dx: 1, dy: 0 })).toThrow(/unavailable/);
  });

  it("places new items above existing items in a flow-form screen while retaining VCI comments", () => {
    const source = [
      "#Version: 2.0", "{ Screens: { Demo: { ObjectType: HmiScreen, Layers: { Layer_0: {",
      "  ObjectType: HmiLayerPart, Items: { Original: { ObjectType: HmiButton, Width: 12, Height: 25 } # first",
      "  }", "} } } } }", "",
    ].join("\n");
    const result = editScreen({ source, batch: { screen: "Demo", operations: [
      { op: "addItem", type: "HmiRectangle", name: "Added", set: { Left: 4, Top: 7 } },
      { op: "moveItemBy", item: "Added", dx: 2, dy: -1 },
    ] } });
    expect(result.diagnostics).toEqual([]);
    expect(result.source).toContain("Original: { ObjectType: HmiButton, Width: 12, Height: 25 }, # first");
    expect(projectVciScreen({ sourcePath: "Screens/Demo.screen.hmi.yml", source: result.source }).root.children[0]?.children)
      .toMatchObject([{ name: "Original" }, { name: "Added", geometry: { x: 6, y: 6 } }]);
  });
});
