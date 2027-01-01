import { describe, expect, it } from "vitest";
import {
  constrainPlacement, createPlacement, placeObject, registryPlacement,
} from "../src/components/ProjectObjectTools";
import { projectVciScreen } from "../src/editor/projection";
import { editScreen } from "../src/editor/screenEdits";

const size = { width: 320, height: 240 };
const far = { x: 900, y: 900 };
const near = { x: -900, y: -900 };

describe("workspace placement", () => {
  it("preserves signed anchors and skips clamping when screen dimensions are inferred", () => {
    const tool = createPlacement("HmiButton", [], "Layer_0");
    expect(constrainPlacement(tool, { x: -200, y: -80 }, size)).toEqual({ x: -200, y: -80 });
    expect(constrainPlacement(tool, near, size)).toEqual({ x: -320, y: -240 });
    expect(constrainPlacement(tool, far, size)).toEqual({ x: 480, y: 440 });
    expect(constrainPlacement(tool, near, null)).toEqual(near);
  });

  it.each([
    ["HmiRectangle", 544, 432],
    ["HmiLine", 544, 432],
    ["HmiPolyline", 544, 432],
    ["HmiPolygon", 544, 432],
    ["HmiCircle", 616, 456],
    ["HmiEllipticalArc", 544, 480],
    ["HmiScreenWindow", 0, 160],
  ] as const)("fits the actual %s geometry flush to the far corner", (type, x, y) => {
    const tool = createPlacement(type, [], "Layer_0");
    const point = constrainPlacement(tool, far, size);
    expect(point).toEqual({ x, y });
    const result = editScreen({
      source: [
        "#Version: 2.0", "Screens:", "  Desk:", "    ObjectType: HmiScreen", "    Width: 320", "    Height: 240",
        "    Layers:", "      Layer_0:", "        ObjectType: HmiLayerPart", "",
      ].join("\n"),
      batch: { screen: "Desk", operations: [placeObject(tool, point!)] },
    });
    expect(result.diagnostics).toEqual([]);
    const view = projectVciScreen({ sourcePath: "Desk.screen.hmi.yml", source: result.source });
    const box = view.root.children[0]!.children[0]!.geometry!;
    expect(box.x + box.width).toBeCloseTo(640);
    expect(box.y + box.height).toBeCloseTo(480);
  });

  it("offsets the center for the circle and the default quarter arc", () => {
    expect(constrainPlacement(createPlacement("HmiCircle", [], ""), near, size)).toEqual({ x: -296, y: -216 });
    expect(constrainPlacement(createPlacement("HmiEllipticalArc", [], ""), near, size)).toEqual({ x: -320, y: -192 });
  });

  it("uses the chosen faceplate dimensions for captured and newly embedded registry types", () => {
    const faceplate = { token: "Pump_V_1_0_0", width: 235, height: 75 };
    const tool = { type: "HmiFaceplateContainer", faceplate };
    expect(constrainPlacement(tool, far, size)).toEqual({ x: 405, y: 405 });
    expect(registryPlacement({ ...faceplate, changes: [] }, "Pump1", "Layer_0", far, size)).toEqual({
      op: "addItem", type: tool.type, name: "Pump1", layer: "Layer_0",
      set: { Left: 405, Top: 405, Width: 235, Height: 75, ContainedType: faceplate.token },
    });
  });

  it("refuses oversized items without shrinking them or adding an embedded faceplate", () => {
    expect(constrainPlacement(createPlacement("HmiScreenWindow", [], ""), near, { width: 200, height: 240 })).toBeNull();
    const embedded = { token: "Tank_V_1_0_0", width: 100, height: 721, changes: [] };
    expect(() => registryPlacement(embedded, "Tank1", "", near, size)).toThrow(/does not fit/u);
  });
});
