import { describe, expect, it } from "vitest";
import { editScreen } from "../src/editor/screenEdits";
import { screenFindings, workspaceScreen } from "../src/editor/workspaceFindings";
import { boundary } from "../src/editor/workspaceGeometry";
import { projectWorkspace, workspaceSource } from "./screenWorkspaceFixture";

function finding(item: string, source = workspaceSource()) {
  const result = screenFindings(projectWorkspace(source)).find((entry) => entry.item === item);
  if (!result) throw new Error(`Missing finding for ${item}.`);
  return result;
}

describe("authored screen boundary findings", () => {
  it("caches a screen revision and separates information from warnings without adding diagnostics", () => {
    const view = projectWorkspace();
    const original = structuredClone(view);
    const findings = screenFindings(view);
    expect(screenFindings(view)).toBe(findings);
    expect(findings).toHaveLength(2);
    expect(findings[0]).toMatchObject({
      item: "Plate", layer: "Layer_0", ancestors: [], ambiguous: false, state: "clipped", severity: "warning",
      bounds: { x: 5, y: 5, width: 294, height: 476 },
      repair: { op: "moveItemBy", item: "Plate", layer: "Layer_0", dx: 0, dy: -1 },
      preview: { x: 5, y: 4, width: 294, height: 476 },
    });
    expect(findings[0]?.message).toMatch(/bottom[^0-9]*1\s*px/iu);
    expect(findings[0]?.message).toContain("480");
    expect(findings[0]?.message).toContain("481");
    expect(findings[1]).toMatchObject({
      item: "Spare", state: "outside", severity: "info", repair: { dx: 120, dy: 50 }, preview: { x: 0, y: 0 },
    });
    expect(findings[1]?.message).toMatch(/off-screen|outside (the )?screen/iu);
    expect(findings[1]?.message).toMatch(/bindings/iu);
    expect(findings[1]?.message).toMatch(/scripts/iu);
    expect(view).toEqual(original);
    const revised = projectWorkspace(workspaceSource({ top: 4 }));
    expect(screenFindings(revised).map((row) => row.item)).toEqual(["Spare"]);
    expect(screenFindings(view)).toBe(findings);
  });

  it("coalesces multiple offending sides and previews an exact unsnapped repair", () => {
    const source = workspaceSource({ left: -1, top: -3 });
    const result = finding("Plate", source);
    expect(result.message).toMatch(/left[^0-9]*1\s*px/iu);
    expect(result.message).toMatch(/top[^0-9]*3\s*px/iu);
    expect(screenFindings(projectWorkspace(source)).filter((row) => row.item === "Plate")).toHaveLength(1);
    expect(result.repair).toMatchObject({ dx: 1, dy: 3 });
    const edited = editScreen({ source, batch: { screen: "Bench", operations: [result.repair!] } });
    expect(edited.diagnostics).toEqual([]);
    expect(screenFindings(projectWorkspace(edited.source)).map((row) => row.item)).toEqual(["Spare"]);
  });

  it("prioritizes workspace violations and returns a repair to the outer edge only", () => {
    const row = finding("Plate", workspaceSource({ left: 700, top: 0 }));
    expect(row).toMatchObject({
      state: "beyond", severity: "warning", repair: { dx: -394, dy: 0 }, preview: { x: 306, y: 0 },
    });
    expect(row.message).toMatch(/workspace/iu);
    expect(row.message).toContain("394");
    expect(finding("Plate", workspaceSource({ left: 306, top: 0 })).state).toBe("outside");
    expect(screenFindings(projectWorkspace(workspaceSource().replace("Width: 300", "")))).toEqual([]);
  });

  it("addresses a protruding child independently and includes descendants in group moves", () => {
    const child = workspaceSource().replace("Left: 200", "Left: 0");
    const view = projectWorkspace(child);
    const rows = screenFindings(view);
    expect(rows.filter((row) => row.item === "Assembly")).toHaveLength(0);
    const indicator = rows.find((row) => row.item === "Indicator");
    expect(indicator).toMatchObject({
      ancestors: ["Assembly"], layer: "Layer_0", repair: { dx: 5, dy: 0 },
    });
    expect(indicator?.bounds.x).toBeCloseTo(-5);
    const group = finding("Assembly", workspaceSource().replace("Left: 200", "Left: -1"));
    expect(group.repair).toMatchObject({ item: "Assembly", dx: 6, dy: 0 });
  });

  it("keeps duplicate names identifiable but disables same-layer ambiguous repairs", () => {
    const duplicate = workspaceSource().replace("Left: 200", "Left: 0").replace("Indicator:", "Plate:");
    const rows = screenFindings(projectWorkspace(duplicate)).filter((row) => row.item === "Plate");
    expect(new Set(rows.map((row) => row.nodeId)).size).toBe(2);
    for (const row of rows) {
      expect(row).toMatchObject({ ambiguous: true, repair: null, preview: null });
      expect(row.repairReason).toMatch(/ambiguous/iu);
    }
    const other = workspaceSource() + [
      "", "      Layer_1:", "        ObjectType: HmiLayerPart", "        Items:",
      "          Plate: { ObjectType: HmiRectangle, Left: -5, Top: 10, Width: 20, Height: 20 }", "",
    ].join("\n");
    expect(screenFindings(projectWorkspace(other)).filter((row) => row.item === "Plate")).toMatchObject([
      { ambiguous: false, repair: { layer: "Layer_0" } }, { ambiguous: false, repair: { layer: "Layer_1" } },
    ]);
  });

  it("preserves findings when repair is unsafe or impossible", () => {
    const child = workspaceSource().replace("Left: 200", "Left: 0\n            Dynamics: { Track: { Property: Left } }");
    const mixed = workspaceSource().replace("HmiRectangle", "HmiCircle\n            CenterX: 5");
    for (const row of [
      finding("Indicator", child), finding("Plate", mixed),
      finding("Plate", workspaceSource({ width: 350 })),
      finding("Plate", workspaceSource().replace("HmiRectangle", "HmiVendorControl")),
    ]) {
      expect(row).toMatchObject({ repair: null, preview: null });
      expect(row.repairReason).not.toBe("");
    }
  });

  it.each(["Width: 60", "Height: 70"])("disables child repair when a rotated parent lacks %s", (dimension) => {
    const source = workspaceSource().replace("Left: 200", "Left: 0").replace(dimension, "RotationAngle: 90");
    const child = finding("Indicator", source);
    expect(child).toMatchObject({ state: "clipped", repair: null, preview: null });
    expect(child.repairReason).toMatch(/Assembly.*transform/iu);
  });

  it("uses screen coordinates for previews when the move operates on rotated axes", () => {
    const source = workspaceSource({ width: 40, height: 30 }).replace("BackColor: 0xFF2266AA",
      "RotationAngle: 90\n            RotationCenterPlacement: AbsoluteToContainer");
    const row = finding("Plate", source);
    expect(row.repair).toMatchObject({ dx: 0, dy: -35 });
    expect(row.preview?.x).toBeCloseTo(0);
    expect(row.preview?.y).toBeCloseTo(5);
  });

  it("recovers a thin visible corner missed by native eight-degree wireframe samples", () => {
    const view = projectWorkspace(`#Version: 2.0
Screens:
  Bench:
    Width: 300
    Height: 480
    Layers:
      Layer_0:
        Items:
          Disk: { ObjectType: HmiCircle, CenterX: -70, CenterY: -70, Radius: 99, RotationAngle: 1 }
`);
    const node = view.root.children[0]!.children[0]!;
    const points = Array.from({ length: 46 }, (_, i) => {
      const angle = (1 + 8 * i) * Math.PI / 180;
      return { x: -70 + 99 * Math.cos(angle), y: -70 + 99 * Math.sin(angle) };
    });
    const xs = points.map((p) => p.x), ys = points.map((p) => p.y);
    const x = Math.min(...xs), y = Math.min(...ys);
    node.geometry = { x, y, width: Math.max(...xs) - x, height: Math.max(...ys) - y, points, kind: "polygon" };
    expect(boundary(node.geometry, view).state).toBe("outside");
    const corrected = workspaceScreen(view);
    expect(workspaceScreen(view)).toBe(corrected);
    expect(screenFindings(view)).toMatchObject([{ item: "Disk", state: "clipped" }]);
    expect(boundary(corrected.root.children[0]!.children[0]!.geometry!, view).state).toBe("clipped");
    expect(node.geometry.points).toBe(points);
  });
});
