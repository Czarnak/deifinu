import { describe, expect, it } from "vitest";
import { projectVciScreen } from "../src/editor/projection";
import { intersectsScreen } from "../src/editor/screenIntersection";

const screen = { width: 100, height: 100 };

function projectCurve(type: string, properties: string, x = 20, y = 10) {
  const view = projectVciScreen({ sourcePath: "Screens/Curves.screen.hmi.yml", source: `#Version: 2.0
Screens:
  Curves:
    Width: 100
    Height: 100
    Layers:
      Main:
        Items:
          Shape: { ObjectType: ${type}, CenterX: ${x}, CenterY: ${y}, ${properties} }
` });
  return view.root.children[0]!.children[0]!.geometry!;
}

describe("workspace curve bounds", () => {
  it("uses the measured screen arc start only when no explicit angle was authored", () => {
    const defaults = projectCurve("HmiEllipticalArc", "RadiusX: 20, RadiusY: 10");
    const explicit = projectCurve("HmiEllipticalArc", "RadiusX: 20, RadiusY: 10, StartAngle: 0");
    expect(defaults.y).toBeCloseTo(0);
    expect(explicit.y).toBeCloseTo(10);
  });

  it("finds thin overlaps at the upper-left corner between ordinary wireframe samples", () => {
    const circle = projectCurve("HmiCircle", "Radius: 99, RotationAngle: 1", -70, -70);
    const ellipse = projectCurve("HmiEllipse", "RadiusX: 99, RadiusY: 50, RotationAngle: 90", -35, -70);
    const sweep = "Radius: 99, StartAngle: 16, AngleRange: 56, RotationAngle: 1";
    expect(intersectsScreen(circle, screen)).toBe(true);
    expect(intersectsScreen(ellipse, screen)).toBe(true);
    expect(intersectsScreen(projectCurve("HmiCircularArc", sweep, -70, -70), screen)).toBe(true);
    expect(intersectsScreen(projectCurve("HmiCircleSegment", sweep, -70, -70), screen)).toBe(true);
  });

  it("preserves analytic unrotated ellipses and excludes a filled curve touching only a corner", () => {
    const ellipse = projectCurve("HmiEllipse", "RadiusX: 50, RadiusY: 25", -30, -20);
    expect(ellipse).toEqual({ kind: "ellipse", x: -80, y: -45, width: 100, height: 50, points: null });
    expect(intersectsScreen(ellipse, screen)).toBe(false);
    expect(intersectsScreen(projectCurve("HmiCircle", "Radius: 50, RotationAngle: 13", -30, -40), screen)).toBe(false);
  });

  it("does not mistake the chord of an exterior arc for contact with the lower-right corner", () => {
    const sweep = "Radius: 99, StartAngle: 72, AngleRange: -56, RotationAngle: 1";
    expect(intersectsScreen(projectCurve("HmiCircularArc", sweep, 30, 30), screen)).toBe(false);
  });

  it("includes the true extrema of a rotated ellipse between wireframe samples", () => {
    const shape = projectCurve("HmiEllipse", "RadiusX: 40, RadiusY: 30, RotationAngle: 45");
    const extent = Math.sqrt((40 ** 2 + 30 ** 2) / 2);
    expect(shape.kind).toBe("polygon");
    expect(shape.x).toBeCloseTo(20 - extent, 10);
    expect(shape.y).toBeCloseTo(10 - extent, 10);
    expect(shape.width).toBeCloseTo(2 * extent, 10);
    expect(shape.height).toBeCloseTo(2 * extent, 10);
  });

  it("includes just the extrema inside an arc crossing zero, in sweep order", () => {
    const arc = projectCurve("HmiEllipticalArc", "RadiusX: 80, RadiusY: 25, StartAngle: 349, AngleRange: 29");
    expect(arc.kind).toBe("arc");
    expect(arc.x + arc.width).toBeCloseTo(100, 10);
    expect(arc.x).toBeCloseTo(20 + 80 * Math.cos(Math.PI / 10), 10);
    const ys = arc.points!.map((point) => point.y);
    expect(ys).toEqual([...ys].sort((a, b) => a - b));
  });

  it("keeps the center and signed sweep of a rotated segment", () => {
    const sector = projectCurve("HmiCircleSegment", "Radius: 80, StartAngle: 47, AngleRange: -70, RotationAngle: -25");
    expect(sector.kind).toBe("polygon");
    expect(sector.points![0]!.x).toBeCloseTo(20, 10);
    expect(sector.points![0]!.y).toBeCloseTo(10, 10);
    expect(sector.x).toBeCloseTo(20, 10);
    expect(sector.x + sector.width).toBeCloseTo(100, 10);
    const ys = sector.points!.slice(1).map((point) => point.y);
    expect(ys).toEqual([...ys].sort((a, b) => b - a));
  });
});
