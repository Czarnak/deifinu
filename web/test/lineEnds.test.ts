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
  it("uses the item box when points are absent and centres the head at its endpoint", () => {
    expect(lineEnds(line())).toEqual({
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
  });

  it("draws filled chevrons with their notches on the start and end points", () => {
    const result = lineEnds(line({ style: { strokeWidth: 3, lineStart: "empty-arrow", lineEnd: "empty-arrow" } }));
    expect(result).toEqual({
      start: "M 4.5 -4.5 L -4.5 0 L 4.5 4.5 L 0 0 Z",
      end: "M 21.5 4.5 L 30.5 0 L 21.5 -4.5 L 26 0 Z",
    });
  });

  it("draws concentric rings with outer radius 1.5w and inner radius 0.6w", () => {
    const result = lineEnds(line({ style: { strokeWidth: 3, lineStart: "empty-circle", lineEnd: "empty-circle" } }));
    for (const [path, center] of [[result?.start, 0], [result?.end, 26]] as const) {
      const edges = Array.from(path?.matchAll(/M ([\d.-]+) 0/g) ?? [], ([, edge]) => Number(edge));
      expect(edges).toHaveLength(2);
      expect(edges[0]).toBeCloseTo(center - 4.5);
      expect(edges[1]).toBeCloseTo(center - 1.8);
    }
  });

  it("uses the nearest distinct polyline segments to orient both caps", () => {
    const result = lineEnds(line({
      kind: "polyline",
      points: [{ x: 0, y: 0 }, { x: 0, y: 0 }, { x: 0, y: 10 }, { x: 20, y: 10 }, { x: 20, y: 10 }],
      style: { strokeWidth: 3, lineStart: "arrow", lineEnd: "arrow" },
    }));
    expect(capTip(result?.start)).toEqual([0, -4.5]);
    expect(capTip(result?.end)).toEqual([24.5, 10]);
  });

  it("leaves missing and incomplete polylines without caps", () => {
    expect(lineEnds(line({ kind: "polyline" }))).toBeUndefined();
    expect(lineEnds(line({ kind: "polyline", points: [{ x: 12, y: 5 }] }))).toBeUndefined();
  });

  it("keeps both caps centred even on a line shorter than either cap", () => {
    const result = lineEnds(line({
      points: [{ x: 0, y: 0 }, { x: 4, y: 0 }],
      style: { strokeWidth: 3, lineStart: "arrow", lineEnd: "arrow" },
    }));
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
  });

  it.each([1, -1])("follows the signed tangent at the start of an elliptical arc with sweep %s", (sweep) => {
    const startAngle = sweep * 10;
    const result = lineEnds(line({
      kind: "elliptical-arc",
      box: { x: 0, y: 0, width: 200, height: 24 },
      arc: { startAngle, angleRange: sweep * 105 },
      style: { strokeWidth: 5, lineStart: "arrow", lineEnd: "line" },
    }));
    const theta = startAngle * Math.PI / 180;
    const directionX = sweep * 100 * Math.sin(theta);
    const directionY = -sweep * 12 * Math.cos(theta);
    const length = Math.hypot(directionX, directionY);
    const endpoint = arcPoint(100, 12, startAngle);
    const [tipX, tipY] = capTip(result?.start) ?? [];
    expect(tipX).toBeCloseTo(endpoint.x + 7.5 * directionX / length);
    expect(tipY).toBeCloseTo(endpoint.y + 7.5 * directionY / length);
  });

  it("draws both caps on a short arc and skips degenerate or closed shapes", () => {
    const arc = line({
      kind: "circular-arc",
      box: { x: 0, y: 0, width: 10, height: 10 },
      arc: { startAngle: 45, angleRange: 2 },
      style: { strokeWidth: 5, lineStart: "arrow", lineEnd: "arrow" },
    });
    const markers = lineEnds(arc);
    expect(markers?.start).toMatch(/^M/);
    expect(markers?.end).toMatch(/^M/);
    expect(lineEnds({ ...arc, arc: { startAngle: 45, angleRange: 0 } })).toBeUndefined();
    expect(lineEnds({ ...arc, kind: "circular-segment" })).toBeUndefined();
    expect(lineEnds(line({ kind: "polygon" }))).toBeUndefined();
    expect(lineEnds(line({ points: [{ x: 0, y: 0 }, { x: 0, y: 0 }] }))).toBeUndefined();
  });
});
