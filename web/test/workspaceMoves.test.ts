import { describe, expect, it } from "vitest";
import {
  canvasBounds, canvasNode, canvasPointOperation, canvasResizeOperation, canvasSelectionMove, projectCanvasScene,
} from "../src/components/projectCanvasGeometry";
import { editScreen, type ScreenEditOperation } from "../src/editor/screenEdits";
import { projectWorkspace, workspacePath, workspaceSource } from "./screenWorkspaceFixture";

function canvas(source = workspaceSource()) {
  const scene = projectCanvasScene({
    rootName: null, inventory: null, screens: [projectWorkspace(source)], scenarios: [],
    entries: new Map(), faceplates: new Map(), screenLibraries: new Map(), tagTables: [], sourceDiagnostics: [],
    manifest: {
      schemaVersion: "0.2", name: "Synthetic", createdAt: "2026-01-01T00:00:00Z",
      source: { tiaVersion: "V21.1", project: null, hmiDevice: null, deviceType: null },
      languages: [], registry: null, contents: { screens: [], scenarios: [], sources: [], faceplates: [] },
    },
    scriptCatalog: {
      screens: new Map(), faceplates: new Map(), globals: new Map(), modules: new Map(), diagnostics: [], roleNames: [],
      apiInventory: { scripts: [], totals: [], willStopBySource: new Map() },
    },
  }, workspacePath)!;
  const item = (name: string) => canvasNode(scene, { item: name, layer: "Layer_0" })!;
  function commit(operations: ScreenEditOperation[]) {
    const result = editScreen({ source, batch: { screen: "Bench", operations } });
    expect(result.diagnostics).toEqual([]);
    return projectWorkspace(result.source);
  }
  return { scene, item, commit };
}

describe("workspace gestures", () => {
  it("snaps and then limits one common translation for the entire selection", () => {
    const { scene, item, commit } = canvas();
    const nodes = [item("Plate"), item("Spare")];
    const moves = canvasSelectionMove(scene, nodes, { x: 2000, y: -2000 }, 32);
    expect(moves.map(({ operation }) => operation)).toMatchObject([
      { item: "Plate", dx: 301, dy: -430 }, { item: "Spare", dx: 301, dy: -430 },
    ]);
    commit(moves.map(({ operation }) => operation));
  });

  it("counts a rotated, protruding child once when moving its group", () => {
    const { scene, item, commit } = canvas();
    const group = item("Assembly");
    const moves = canvasSelectionMove(scene, [group, item("Indicator")], { x: -1000, y: 0 }, 16);
    expect(moves.map(({ operation }) => operation)).toMatchObject([{ item: "Assembly", dx: -495, dy: 0 }]);
    expect(canvasBounds(scene, group)).toMatchObject({ x: 195, y: 100, width: 65, height: 70 });
    commit(moves.map(({ operation }) => operation));
  });

  it("converts a limited translation back to container-pivot axes", () => {
    const source = workspaceSource({ width: 40, height: 30 }).replace("BackColor: 0xFF2266AA",
      "RotationAngle: 90\n            RotationCenterPlacement: AbsoluteToContainer");
    const { scene, item, commit } = canvas(source);
    const moves = canvasSelectionMove(scene, [item("Plate")], { x: -2000, y: 0 }, null);
    expect(moves[0]?.operation).toMatchObject({ dx: 0, dy: 265 });
    commit(moves.map(({ operation }) => operation));
  });

  it("limits the moving resize edge while preserving the other dimension and anchor", () => {
    const { scene, item, commit } = canvas();
    const result = canvasResizeOperation(scene, item("Plate"), { x: 2000, y: 4 }, null)!;
    expect(result.outline).toMatchObject({ x: 5, y: 5, width: 595, height: 480 });
    commit([result.operation]);
  });

  it("rechecks the corrected origin after resizing a rotated box to the bottom edge", () => {
    const source = workspaceSource({ width: 40, height: 30 }).replace("BackColor: 0xFF2266AA", "RotationAngle: 90");
    const { scene, item, commit } = canvas(source);
    const result = canvasResizeOperation(scene, item("Plate"), { x: 0, y: 2000 }, null)!;
    expect(result.outline.x).toBeCloseTo(40);
    expect(result.outline.y).toBeCloseTo(0);
    expect(result.outline.width).toBe(960);
    commit([result.operation]);
  });

  it("finds the last even resize when pivot rounding pushes odd widths beyond the limit", () => {
    const source = workspaceSource({ left: 560, top: 10, width: 40, height: 40 })
      .replace("BackColor: 0xFF2266AA", "RotationAngle: 90");
    const { scene, item, commit } = canvas(source);
    const result = canvasResizeOperation(scene, item("Plate"), { x: 0, y: 5 }, null)!;
    expect(result.operation).toMatchObject({ width: 44, height: 40, dx: -2, dy: 2 });
    commit([result.operation]);
  });

  it("allows an endpoint to cross its neighbor before reaching the workspace limit", () => {
    const source = workspaceSource({ left: -299 }).replace("HmiRectangle", "HmiLine")
      .replace("Width: 294", "X2: 1").replace("Height: 476", "Y2: 0");
    const { scene, item, commit } = canvas(source);
    const result = canvasPointOperation(scene, item("Plate"), 1, { x: -5, y: 0 }, null)!;
    expect(result.positions).toEqual([{ x: -299, y: 5 }, { x: -300, y: 5 }]);
    commit(result.operations);
  });

  it("retains a circular shape and integral radius when the nearest edge falls on an odd pixel", () => {
    const source = workspaceSource().replace("HmiRectangle", "HmiCircle")
      .replace("Left: 5 #", "CenterX: 11 #").replace("Top: 5", "CenterY: 11")
      .replace("Width: 294", "Radius: 10").replace("Height: 476", "");
    const { scene, item, commit } = canvas(source);
    const result = canvasResizeOperation(scene, item("Plate"), { x: 900, y: 900 }, null)!;
    expect(result.outline).toMatchObject({ x: 1, y: 1, width: 598, height: 598 });
    commit([result.operation]);
  });

  it("keeps the fixed point of a rotated line when dragging the other endpoint to the left limit", () => {
    const source = workspaceSource({ left: 4 }).replace("HmiRectangle", "HmiLine")
      .replace("Width: 294", "X2: 40").replace("Height: 476", "Y2: 40")
      .replace("BackColor: 0xFF2266AA", "RotationAngle: 90");
    const { scene, item, commit } = canvas(source);
    const result = canvasPointOperation(scene, item("Plate"), 1, { x: -1000, y: 0 }, null)!;
    expect(result.positions[0]?.x).toBeCloseTo(44);
    expect(result.positions[0]?.y).toBeCloseTo(5);
    expect(result.positions[1]?.x).toBeCloseTo(-300);
    expect(result.positions[1]?.y).toBeCloseTo(45);
    expect(result.operations.map(({ op }) => op)).toEqual(["setItemPoints", "moveItemBy"]);
    commit(result.operations);
  });

  it("limits a vertex to the workspace and preserves the other endpoint", () => {
    const source = workspaceSource().replace("HmiRectangle", "HmiLine")
      .replace("Width: 294", "X2: 40").replace("Height: 476", "Y2: 40");
    const { scene, item, commit } = canvas(source);
    const result = canvasPointOperation(scene, item("Plate"), 1, { x: 1000, y: 2 }, null)!;
    expect(result.positions).toEqual([{ x: 5, y: 5 }, { x: 600, y: 47 }]);
    commit(result.operations);
  });
});
