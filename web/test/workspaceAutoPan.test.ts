import { describe, expect, it } from "vitest";
import { edgeDelta } from "../src/components/workspaceAutoPan";

const pane = { left: 20, top: 50, width: 500, height: 240 };

describe("workspace edge speed", () => {
  it("uses the viewport edge with a 30px ramp and caps long frames", () => {
    expect(edgeDelta(pane, { x: 50, y: 80 }, 25)).toEqual({ x: 0, y: 0 });
    const slow = edgeDelta(pane, { x: 35, y: 170 }, 20);
    const fast = edgeDelta(pane, { x: 20, y: 170 }, 20);
    expect(fast.x).toBeLessThan(slow.x);
    expect(slow.x).toBeLessThan(0);
    expect(fast.y).toBe(0);
    expect(edgeDelta(pane, { x: -300, y: 170 }, 600).x).toBeCloseTo(fast.x * 2);
    expect(edgeDelta(pane, { x: 520, y: 170 }, 10).x).toBeCloseTo(-fast.x / 2);
  });

  it("limits diagonal speed and leaves a stationary zone even in a tiny pane", () => {
    const corner = edgeDelta(pane, { x: 520, y: 290 }, 20);
    const side = edgeDelta(pane, { x: 520, y: 150 }, 20);
    expect(corner.x).toBeGreaterThan(0);
    expect(corner.y).toBeCloseTo(corner.x);
    expect(Math.hypot(corner.x, corner.y)).toBeCloseTo(side.x);
    expect(edgeDelta({ ...pane, width: 25, height: 30 }, { x: 31, y: 68 }, 20)).toEqual({ x: 0, y: 0 });
  });
});
