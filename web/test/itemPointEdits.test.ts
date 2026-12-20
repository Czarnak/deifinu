import { describe, expect, it } from "vitest";
import { editScreenJson } from "../src/editor/cliBridge";
import { readItemPoints, type ItemPoint } from "../src/editor/itemGeometryEdits";
import { projectVciScreen } from "../src/editor/projection";
import { editScreen, type ScreenEditOperation } from "../src/editor/screenEdits";

const sourcePath = "Screens/Demo.screen.hmi.yml";

function wrap(item: string): string {
  return [
    "#Version: 2.0", "Screens:", "  Demo:", "    ObjectType: HmiScreen", "    Layers:",
    "      Layer_0:", "        ObjectType: HmiLayerPart", "        Items:", "          Target:",
    ...item.split("\n").map((line) => "            " + line), "",
  ].join("\n");
}

function update(source: string, points: readonly ItemPoint[]) {
  return editScreen({ source, batch: { screen: "Demo", operations: [{ op: "setItemPoints", item: "Target", points }] } });
}

function projectPoints(source: string): ItemPoint[] | null {
  const item = projectVciScreen({ sourcePath, source }).root.children[0]?.children[0];
  return item ? readItemPoints(item.objectType, item.properties) : null;
}

describe("VCI point editing", () => {
  it("writes local line endpoints via the CLI bridge and reconciles retained bounds", () => {
    const source = wrap("ObjectType: HmiLine\nLeft: -9\nTop: 18\nWidth: 10\nHeight: 20\nX2: 10\nY2: 20\nOther: retained");
    const points = [{ x: -1, y: 1 }, { x: 9, y: -7 }];
    const operation: ScreenEditOperation = { op: "setItemPoints", item: "Target", points, layer: "Layer_0" };
    const result = JSON.parse(editScreenJson(JSON.stringify({
      source, batch: { screen: "Demo", operations: [operation] },
    }))) as { source: string; diagnostics: unknown[] };
    expect(result.diagnostics).toEqual([]);
    expect(projectPoints(result.source)).toEqual(points);
    expect(result.source).toContain("Left: -9\n            Top: 18\n            Width: 10\n            Height: 8");
    expect(result.source).toContain("Other: retained");
  });

  it("preserves comments, line endings and unchanged point spellings for a coordinate edit", () => {
    const source = wrap([
      "ObjectType: HmiPolygon", "Width: 20", "Height: 10", "Points:", '  - "-10,2" # shared',
      "  - 0,12 # vertex", '  - "10,2" # unchanged', "Other: retained",
    ].join("\n")).replaceAll("\n", "\r\n");
    const result = update(source, [{ x: -10, y: 2 }, { x: 5, y: 17 }, { x: 10, y: 2 }]);
    expect(result.diagnostics).toEqual([]);
    expect(result.source).toBe(source.replace("Height: 10", "Height: 15").replace("0,12 # vertex", '"5,17" # vertex'));
  });

  it("retains surviving vertices and a block sequence's neighboring fields when adding a point", () => {
    const source = wrap([
      "ObjectType: HmiPolyline", "Width: 12", "Height: 8", "Points: # heading", '  - "0,0" # first',
      "  - 12,8 # second", "Other: retained",
    ].join("\n"));
    const points = [{ x: 0, y: 0 }, { x: 4, y: -2 }, { x: 12, y: 8 }];
    const result = update(source, points);
    expect(result.diagnostics).toEqual([]);
    expect(projectPoints(result.source)).toEqual(points);
    expect(result.source).toContain('Points: # heading\n              - "0,0" # first');
    expect(result.source).toContain("12,8 # second\n            Other: retained");
    expect(result.source).toContain("Height: 10");
  });

  it("can shorten a flow sequence without rewriting a following field", () => {
    const source = '#Version: 2.0\n{ Screens: { Demo: { ObjectType: HmiScreen, Layers: { Layer_0: { ObjectType: HmiLayerPart, Items: { Target: { ObjectType: HmiPolyline, Points: ["0,1", "4,-2", "6,8"], Other: retained } } } } } } }\n';
    const points = [{ x: 0, y: 1 }, { x: 6, y: 8 }];
    const result = update(source, points);
    expect(result.diagnostics).toEqual([]);
    expect(projectPoints(result.source)).toEqual(points);
    expect(result.source).toContain("], Other: retained");
    expect(result.source).not.toContain("4,-2");
  });

  it("rejects malformed, underspecified, dynamic and overflowing point edits", () => {
    const line = wrap("ObjectType: HmiLine\nX2: 6\nOther: retained");
    expect(update(line, [{ x: 0, y: 0 }])).toMatchObject({ source: line, diagnostics: [{ code: "invalid_geometry" }] });
    expect(update(line, [{ x: 0, y: 0 }, { x: 0.1, y: 6 }])).toMatchObject({
      source: line, diagnostics: [{ code: "invalid_operation" }],
    });
    expect(update(line, [{ x: -1, y: 0 }, { x: 2_147_483_647, y: 6 }])).toMatchObject({
      source: line, diagnostics: [{ code: "invalid_geometry" }],
    });
    const polyline = wrap([
      "ObjectType: HmiPolyline", "Points:", '  - "0,0"', '  - "8,0"', "Dynamics:", "  Animate:",
      "    Property: Points", "    ObjectType: HmiScript", "Other: retained",
    ].join("\n"));
    expect(update(polyline, [{ x: 0, y: 0 }, { x: 8, y: 2 }])).toMatchObject({
      source: polyline, diagnostics: [{ code: "dynamic_geometry", property: "Points" }],
    });
  });
});
