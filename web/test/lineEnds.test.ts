import { describe, expect, it } from "vitest";
import { arcPoint, lineEnds } from "../src/render/view/lineEnds";

type LineItem = Parameters<typeof lineEnds>[0];

function line(values: Partial<LineItem> = {}): LineItem {
  return {
    kind: "line",
    box: { x: 70, y: 120, width: 26, height: 0 },
    style: { strokeWidth: 3, lineStart: "line", lineEnd: "arrow" },
    ...values,
  };
}

function capTip(path: string | undefined): number[] | undefined {
  return path?.split(" ").slice(1, 3).map(Number);
}

describe("line ends", () => {
  it("uses the item box when points are absent and centres the head at the untrimmed endpoint", () => {
    expect(lineEnds(line())).toEqual({
      points: [{ x: 0, y: 0 }, { x: 21.5, y: 0 }],
      start: undefined,
      end: "M 30.5 0 L 21.5 4.5 L 21.5 -4.5 Z",
    });
  });

  it("uses the angle of a diagonal shaft", () => {
    const result = lineEnds(line({
      points: [{ x: 0, y: 20 }, { x: 20, y: 0 }],
      style: { strokeWidth: 2, lineStart: "line", lineEnd: "arrow" },
    }));
    const offset = 3 / Math.sqrt(2);
    const [tipX, tipY] = capTip(result?.end) ?? [];
    expect(tipX).toBeCloseTo(20 + offset);
    expect(tipY).toBeCloseTo(-offset);
    expect(result?.points?.[1]?.x).toBeCloseTo(20 - offset);
    expect(result?.points?.[1]?.y).toBeCloseTo(offset);
  });

  it("uses the nearest distinct polyline segments and drops repeated endpoint vertices from the trimmed shaft", () => {
    const result = lineEnds(line({
      kind: "polyline",
      points: [{ x: 0, y: 0 }, { x: 0, y: 0 }, { x: 0, y: 10 }, { x: 20, y: 10 }, { x: 20, y: 10 }],
      style: { strokeWidth: 3, lineStart: "arrow", lineEnd: "arrow" },
    }));
    expect(result?.points).toEqual([{ x: 0, y: 4.5 }, { x: 0, y: 10 }, { x: 15.5, y: 10 }]);
    expect(capTip(result?.start)).toEqual([0, -4.5]);
    expect(capTip(result?.end)).toEqual([24.5, 10]);
  });

  it("keeps both caps centred on a very short line and clamps the shaft without reversing it", () => {
    const result = lineEnds(line({
      points: [{ x: 0, y: 0 }, { x: 4, y: 0 }],
      style: { strokeWidth: 3, lineStart: "arrow", lineEnd: "arrow" },
    }));
    expect(result?.points).toEqual([{ x: 2, y: 0 }, { x: 2, y: 0 }]);
    expect(capTip(result?.start)).toEqual([-4.5, 0]);
    expect(capTip(result?.end)).toEqual([8.5, 0]);
  });

  it("follows the signed tangent at the end of a negative elliptical arc", () => {
    const result = lineEnds(line({
      kind: "elliptical-arc",
      box: { x: 0, y: 0, width: 80, height: 40 },
      arc: { startAngle: 0, angleRange: -90 },
    }));
    const [tipX, tipY] = capTip(result?.end) ?? [];
    expect(tipX).toBeCloseTo(35.5);
    expect(tipY).toBeCloseTo(0);
    expect(result?.arc?.startAngle).toBe(0);
    expect(result?.arc?.angleRange).toBeCloseTo(-90 + Math.asin(4.5 / 40) * 180 / Math.PI);
  });

  it.each([1, -1])("meets the head's base on a flattened ellipse with sweep %s", (sweep) => {
    const startAngle = sweep * 10;
    const result = lineEnds(line({
      kind: "elliptical-arc",
      box: { x: 0, y: 0, width: 200, height: 24 },
      arc: { startAngle, angleRange: sweep * 105 },
      style: { strokeWidth: 5, lineStart: "arrow", lineEnd: "line" },
    }));
    const theta = startAngle * Math.PI / 180;
    const directionX = -sweep * 100 * Math.sin(theta);
    const directionY = sweep * 12 * Math.cos(theta);
    const endpoint = arcPoint(100, 12, startAngle);
    const shaftStart = arcPoint(100, 12, result?.arc?.startAngle ?? NaN);
    const projection = (shaftStart.x - endpoint.x) * directionX + (shaftStart.y - endpoint.y) * directionY;
    expect(projection / Math.hypot(directionX, directionY)).toBeCloseTo(7.5, 6);
  });

  it("meets the side of the triangle when the curve bends away before reaching the base", () => {
    const result = lineEnds(line({
      kind: "elliptical-arc",
      box: { x: 0, y: 0, width: 200, height: 24 },
      arc: { startAngle: 0, angleRange: 105 },
      style: { strokeWidth: 5, lineStart: "arrow", lineEnd: "line" },
    }));
    const shaftStart = arcPoint(100, 12, result?.arc?.startAngle ?? NaN);
    const inward = shaftStart.y - 12;
    expect(inward).toBeLessThan(7.5);
    expect(200 - shaftStart.x).toBeCloseTo((inward + 7.5) / 2, 6);
  });

  it("keeps a flat arc's shaft connected to its circle when the curve leaves sideways", () => {
    const result = lineEnds(line({
      kind: "elliptical-arc",
      box: { x: 0, y: 0, width: 200, height: 8 },
      arc: { startAngle: 0, angleRange: 105 },
      style: { strokeWidth: 5, lineStart: "circle", lineEnd: "line" },
    }));
    const shaftStart = arcPoint(100, 4, result?.arc?.startAngle ?? NaN);
    expect(200 - shaftStart.x).toBeCloseTo(7.5 / Math.SQRT2, 6);
    expect(Math.hypot(200 - shaftStart.x, shaftStart.y - 4)).toBeLessThan(7.5);
    expect(result?.arc?.angleRange).toBeGreaterThan(80);
  });

  it("clamps two caps on a short arc and skips degenerate or closed shapes", () => {
    const arc = line({
      kind: "circular-arc",
      box: { x: 0, y: 0, width: 10, height: 10 },
      arc: { startAngle: 45, angleRange: 2 },
      style: { strokeWidth: 5, lineStart: "arrow", lineEnd: "arrow" },
    });
    expect(lineEnds(arc)?.arc?.angleRange).toBeCloseTo(0);
    expect(lineEnds({ ...arc, arc: { startAngle: 45, angleRange: 0 } })).toBeUndefined();
    expect(lineEnds({ ...arc, kind: "circular-segment" })).toBeUndefined();
    expect(lineEnds(line({ kind: "polygon" }))).toBeUndefined();
    expect(lineEnds(line({ points: [{ x: 0, y: 0 }, { x: 0, y: 0 }] }))).toBeUndefined();
  });
});
