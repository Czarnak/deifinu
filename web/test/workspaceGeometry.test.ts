import { describe, expect, it } from "vitest";
import { snapCanvasPoint } from "../src/components/projectCanvasGeometry";
import {
  authoredSize, boundary, constrainMove, fitTranslation, rotatePoint, screenBounds, screenFootprints, unionBoxes, workspaceBounds,
} from "../src/editor/workspaceGeometry";
import { projectWorkspace, workspaceSource } from "./screenWorkspaceFixture";

const screen = { width: 300, height: 480 };
const area = workspaceBounds(screen);
const plate = { x: 5, y: 5, width: 294, height: 476 };

describe("workspace geometry", () => {
  it("uses only the configured dimensions, never the projected extent", () => {
    expect(area).toEqual({ x: -300, y: -480, width: 900, height: 1440 });
    expect(authoredSize(projectWorkspace())).toEqual(screen);
    expect(authoredSize(projectWorkspace(workspaceSource().replace("Width: 300", "")))).toBeNull();
    expect(authoredSize(projectWorkspace(workspaceSource().replace("Height: 480", "Height: 0")))).toBeNull();
  });

  it("distinguishes flush edges, clipping, exterior contact and corner overhangs", () => {
    expect(boundary(plate, screen)).toEqual({ state: "clipped", overflow: { bottom: 1 } });
    expect(boundary({ ...plate, x: 6, y: 4 }, screen).state).toBe("inside");
    expect(boundary({ ...plate, x: -294 }, screen).state).toBe("outside");
    expect(boundary({ ...plate, x: -1, y: -3 }, screen).overflow).toEqual({ left: 1, top: 3 });
    expect(boundary({ ...plate, x: 300, y: 480 }, screen).overflow).toEqual({ right: 294, bottom: 476 });
  });

  it("limits the entire selection by one translation, even across a negative origin", () => {
    const group = unionBoxes([plate, { x: -100, y: -20, width: 5, height: 40 }])!;
    expect(constrainMove(group, area, { x: -1000, y: -2000 })).toEqual({ x: -200, y: -460 });
    expect(constrainMove(group, area, { x: 400, y: 700 })).toEqual({ x: 301, y: 479 });
    expect(constrainMove(plate, area)).toEqual({ x: 0, y: 0 });
    expect(constrainMove(plate, screenBounds(screen))).toEqual({ x: 0, y: -1 });
    expect(constrainMove({ ...plate, width: 901 }, area)).toBeNull();
  });

  it("fits an outer limit using whole units, with stable floating point edges", () => {
    const box = { ...plate, x: 306.00000000001, y: -480.25 };
    expect(constrainMove(box, area)).toEqual({ x: 0, y: 1 });
    expect(constrainMove({ ...box, x: 306.01 }, area)).toEqual({ x: -1, y: 1 });
    expect(constrainMove({ ...plate, x: 0.1, width: 900 }, area)).toBeNull();
    expect(unionBoxes([])).toBeNull();
  });

  it("keeps child offsets local and includes the rotated child in its parent's footprint", () => {
    const rows = screenFootprints(projectWorkspace());
    const parent = rows.find((row) => row.node.name === "Assembly")!;
    expect(parent.bounds).toEqual({ x: 195, y: 100, width: 65, height: 70 });
    const child = rows.find((row) => row.node.name === "Indicator")!;
    expect(child).toMatchObject({
      layer: "Layer_0", ancestors: ["Assembly"], bounds: { x: 195, y: 115, width: 30, height: 40 },
    });
    expect(child.node.properties.Left).toBe(-10);
  });

  it("solves in local integer coordinates with fixed pivots, and rechecks both axes", () => {
    expect(fitTranslation(plate, screenBounds(screen), 90)).toEqual({ x: -1, y: 0 });
    const adjusted = fitTranslation(plate, screenBounds(screen), 45)!;
    const move = rotatePoint(adjusted, 45);
    expect(move.y).toBeLessThanOrEqual(-1);
    expect(move.x).toBeCloseTo(0);
    expect(fitTranslation({ ...plate, width: 901 }, area, 90)).toBeNull();
    expect(fitTranslation({ ...plate, x: 1e30 }, area, 90)).toBeNull();
    expect(fitTranslation({ ...plate, x: -0.5 }, area, 0)).toEqual({ x: 0, y: 0 });
  });

  it("finds the nearest valid integer move for a narrow rotated fit", () => {
    const box = { x: -5.9641016151, y: 8.4019237886, width: 9.9282032303, height: 9.1961524227 };
    expect(fitTranslation(box, { x: 0, y: 0, width: 10, height: 30 }, 30)).toEqual({ x: 4, y: -5 });
    const thin = { x: -0.510, y: 25, width: 899.887, height: 80 };
    expect(fitTranslation(thin, { x: 0, y: 0, width: 900, height: 480 }, 5)).toEqual({ x: 1, y: 5 });
  });

  it("keeps grid ties consistent across zero and round-trips a rotated local offset", () => {
    const tied = snapCanvasPoint({ x: -5, y: 5 }, 10);
    expect(tied.x === 0 && tied.y === 10).toBe(true);
    const local = rotatePoint(rotatePoint({ x: -17, y: 13 }, 27), -27);
    expect(local.x).toBeCloseTo(-17);
    expect(local.y).toBeCloseTo(13);
  });
});
