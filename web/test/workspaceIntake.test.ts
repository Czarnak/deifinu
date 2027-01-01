import { describe, expect, it } from "vitest";
import { planWorkspaceIntake } from "../src/editor/workspaceIntake";
import { workspaceProblems } from "../src/editor/workspaceValidation";
import { workspacePath, workspaceSource } from "./screenWorkspaceFixture";

function plan(source: string) {
  return planWorkspaceIntake(source, "Bench", workspacePath);
}

describe("fresh editable workspace intake", () => {
  it("preserves ordinary overhangs, outside monitors and exact workspace contact byte for byte", () => {
    for (const source of [workspaceSource(), workspaceSource({ left: 306, top: -480 })]) {
      expect(plan(source)).toEqual({ source, adjustments: [], operations: [] });
    }
  });

  it("moves only offending coordinates, retains scripting and comments, and is repeatable", () => {
    const source = workspaceSource({ left: -1000, top: 1000 })
      .replace("BackColor:", "Dynamics: { Visible: { Property: Visible, Script: Monitor } }\n            BackColor:")
      .replaceAll("\n", "\r\n");
    const result = plan(source);
    expect(result.operations).toEqual([{ op: "moveItemBy", item: "Plate", layer: "Layer_0", dx: 700, dy: -516 }]);
    expect(result.source).toBe(source.replace("Left: -1000", "Left: -300").replace("Top: 1000", "Top: 484"));
    expect(result.adjustments).toEqual([{
      sourcePath: workspacePath, screen: "Bench", layer: "Layer_0", item: "Plate",
      before: { x: -1000, y: 1000, width: 294, height: 476 },
      after: { x: -300, y: 484, width: 294, height: 476 },
      sides: ["left", "bottom"], becameVisible: false, overlaps: [],
    }]);
    expect(plan(source)).toEqual(result);
    expect(plan(result.source)).toEqual({ source: result.source, adjustments: [], operations: [] });
  });

  it("moves the group by its protruding rotated child without changing any local coordinates", () => {
    const source = workspaceSource().replace("Left: 200", "Left: -300");
    const result = plan(source);
    expect(result.source).toBe(source.replace("Left: -300", "Left: -295"));
    expect(result.adjustments).toMatchObject([{
      item: "Assembly", before: { x: -305, width: 65 }, after: { x: -300, width: 65 }, sides: ["left"],
    }]);
    expect(workspaceProblems(result.source, "Bench")).toEqual([]);
  });

  it("uses the authored movement axes for absolute rotations and verifies the final projection", () => {
    const source = workspaceSource({ top: 300, width: 40, height: 30 }).replace("BackColor: 0xFF2266AA",
      "RotationAngle: 90\n            RotationCenterPlacement: AbsoluteToContainer");
    const result = plan(source);
    expect(result.operations).toEqual([{ op: "moveItemBy", item: "Plate", layer: "Layer_0", dx: 0, dy: -30 }]);
    expect(result.source).toBe(source.replace("Top: 300", "Top: 270"));
    expect(workspaceProblems(result.source, "Bench")).toEqual([]);
  });

  it("reports new visibility and only newly introduced overlaps in the final positions", () => {
    const result = plan(workspaceSource({ left: 650, top: 100, width: 400, height: 50 }));
    expect(result.adjustments).toMatchObject([{
      item: "Plate", sides: ["right"], becameVisible: true, overlaps: ["Assembly"], after: { x: 200, y: 100 },
    }]);
    const existing = plan(workspaceSource({ left: -320, top: -50 }));
    expect(existing.adjustments[0]?.overlaps).toEqual([]);
    const hidden = plan(workspaceSource({ left: 650, width: 400 }).replace("BackColor:", "Visible: False\n            BackColor:"));
    expect(hidden.adjustments[0]?.becameVisible).toBe(false);
  });

  it("reports collisions between two adjusted objects after one coherent edit", () => {
    const source = workspaceSource({ left: -700, top: -50 }).replace("Left: -120", "Left: -900");
    const result = plan(source);
    expect(result.adjustments).toMatchObject([
      { item: "Plate", overlaps: ["Spare"] },
      { item: "Spare", overlaps: ["Plate"] },
    ]);
    expect(workspaceProblems(result.source, "Bench")).toEqual([]);
  });

  it("reports a newly exposed child even when its sibling was already visible", () => {
    const source = workspaceSource().replace("Left: 200", "Left: -301").replace("Width: 60", "Width: 400")
      .replace("Left: -10", "Left: 350")
      .replace("              Indicator:",
        "              Other: { ObjectType: HmiRectangle, Left: 281, Top: 10, Width: 20, Height: 20 }\n              Indicator:");
    expect(plan(source).adjustments).toMatchObject([{ item: "Assembly", becameVisible: true }]);
  });

  it("reports a new possible overlap with an axis-aligned line", () => {
    const source = workspaceSource({ left: 700, top: 100, width: 100, height: 100 })
      .replace("          Spare:", "          Line: { ObjectType: HmiLine, Left: 510, Top: 150, X2: 70 }\n          Spare:");
    expect(plan(source).adjustments[0]!.overlaps).toContain("Line");
  });

  it.each([
    ["mixed circle", workspaceSource({ left: 700, top: 1000, width: 100, height: 100 })
      .replace("HmiRectangle", "HmiCircle\n            CenterX: 700\n            Radius: 10")],
    ["oversized", workspaceSource({ width: 901 })],
    ["dynamic", workspaceSource({ left: 700 }).replace("BackColor:", "Dynamics: { Track: { Property: Left } }\n            BackColor:")],
    ["unsupported", workspaceSource({ left: 700 }).replace("HmiRectangle", "HmiUnknownControl")],
    ["ambiguous", workspaceSource({ left: 700 }).replace("Indicator:", "Plate:")],
    ["incomplete", workspaceSource({ left: 700 }).replace("Width: 294", "")],
    ["dynamic rotation", workspaceSource({ left: 700 }).replace("BackColor:", "Dynamics: { RotationAngle: {} }\n            BackColor:")],
  ])("rejects outliers with the affected screen and item (%s)", (_, source) => {
    expect(() => plan(source)).toThrow(/Bench.*Plate/u);
  });

  it("does not invent a missing screen dimension from content or silently accept a mismatched screen", () => {
    const source = workspaceSource({ left: -700 }).replace("Width: 300", "");
    expect(plan(source)).toEqual({ source, adjustments: [], operations: [] });
    expect(() => planWorkspaceIntake(workspaceSource(), "Other", workspacePath)).toThrow(/Other/u);
  });
});
