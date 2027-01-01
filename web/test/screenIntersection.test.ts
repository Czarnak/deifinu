import { describe, expect, it } from "vitest";
import { intersectsScreen } from "../src/editor/screenIntersection";
import type { ScreenGeometry } from "../src/generated/types";

const screen = { width: 100, height: 60 };

function path(kind: "polygon" | "line" | "polyline" | "arc", ...vertices: [number, number][]): ScreenGeometry {
  const xs = vertices.map(([x]) => x);
  const ys = vertices.map(([, y]) => y);
  const x = Math.min(...xs);
  const y = Math.min(...ys);
  return {
    kind, x, y, width: Math.max(...xs) - x, height: Math.max(...ys) - y,
    points: vertices.map(([x, y]) => ({ x, y })),
  };
}

describe("screen intersection in projected coordinates", () => {
  it("distinguishes exterior contact and rotation noise from a small overlap", () => {
    const box: ScreenGeometry = { kind: "box", x: -10, y: 12, width: 10, height: 4, points: null };
    expect(intersectsScreen(box, screen)).toBe(false);
    expect(intersectsScreen({ ...box, x: 100 - 1e-11 }, screen)).toBe(false);
    expect(intersectsScreen({ ...box, x: 100 - 1e-6 }, screen)).toBe(true);
    expect(intersectsScreen({ ...box, x: 20, y: 59 }, screen)).toBe(true);
    expect(intersectsScreen({ ...box, x: 20, width: 0 }, screen)).toBe(false);
  });

  it("uses the nearest point of the screen to test an ellipse, including tangency at a corner", () => {
    const ellipse: ScreenGeometry = { kind: "ellipse", x: -8, y: -18, width: 10, height: 20, points: null };
    // The corner lies at normalized coordinates (3/5, 4/5) from the center.
    expect(intersectsScreen(ellipse, screen)).toBe(false);
    expect(intersectsScreen({ ...ellipse, x: -9 }, screen)).toBe(false);
    expect(intersectsScreen({ ...ellipse, x: -7 }, screen)).toBe(true);
    expect(intersectsScreen({ ...ellipse, x: 98, y: 30 }, screen)).toBe(true);
  });

  it("ignores an empty corner of a rotated shape's bounds and exterior tangency", () => {
    const diamond = (x: number) => path("polygon", [x, -12], [x + 8, -4], [x, 4], [x - 8, -4]);
    expect(intersectsScreen(diamond(-5), screen)).toBe(false);
    expect(intersectsScreen(diamond(-4), screen)).toBe(false);
    expect(intersectsScreen(diamond(-3), screen)).toBe(true);
    expect(intersectsScreen(path("polygon", [0, -5], [0, 65], [-10, 30]), screen)).toBe(false);
  });

  it("checks polygon interiors, closing edges and concave gaps even without a vertex on screen", () => {
    expect(intersectsScreen(path("polygon", [-5, -5], [105, -5], [105, 65], [-5, 65]), screen)).toBe(true);
    expect(intersectsScreen(path("polygon", [-5, 30], [-5, -5], [50, -5]), screen)).toBe(true);
    expect(intersectsScreen(path("polygon", [-5, 30], [-5, -5], [50, -5], [50, -1], [-1, -1], [-1, 30]), screen)).toBe(false);
    expect(intersectsScreen(path("polygon", [-1, -1], [10, 10], [50, 50]), screen)).toBe(false);
  });

  it("keeps crossing and coincident lines with zero spans and checks endpoints inclusively", () => {
    expect(intersectsScreen(path("line", [-1, 60], [101, 60]), screen)).toBe(true);
    expect(intersectsScreen(path("line", [100, -1], [100, 61]), screen)).toBe(true);
    expect(intersectsScreen(path("line", [100, 60], [100, 60]), screen)).toBe(true);
    expect(intersectsScreen(path("line", [-2, 2], [2, -2]), screen)).toBe(true);
    expect(intersectsScreen(path("line", [-3, 2], [2, -3]), screen)).toBe(false);
    expect(intersectsScreen(path("line", [-1, 10], [-1, 10]), screen)).toBe(false);
  });

  it.each(["arc", "polyline"] as const)("uses individual %s segments without closing the path", (kind) => {
    expect(intersectsScreen(path(kind, [-5, 30], [-5, -5], [50, -5]), screen)).toBe(false);
    expect(intersectsScreen(path(kind, [-5, 30], [-5, 0], [50, 0]), screen)).toBe(true);
    expect(intersectsScreen(path(kind, [10, -5], [10, 65]), screen)).toBe(true);
  });
});
