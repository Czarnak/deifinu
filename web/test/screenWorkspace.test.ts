import { describe, expect, it } from "vitest";
import { editScreen } from "../src/editor/screenEdits";
import { projectWorkspace, workspaceSource } from "./screenWorkspaceFixture";

describe("screen workspace source contract", () => {
  it("retains the configured size, overhangs and signed positions when projecting a screen", () => {
    const screen = projectWorkspace();
    expect(screen).toMatchObject({ width: 300, height: 480, diagnostics: [] });
    expect(screen.root.children[0]?.children).toMatchObject([
      { name: "Plate", geometry: { x: 5, y: 5, width: 294, height: 476 } },
      { name: "Spare", geometry: { x: -120, y: -50, width: 80, height: 30 } },
      { name: "Assembly", children: [{ name: "Indicator" }] },
    ]);
  });

  it("preserves unrelated source and companions when a move crosses the screen edge", () => {
    const source = workspaceSource();
    const files = { source, triggerModule: "// preserved companion\n" };
    const result = editScreen({ ...files, batch: { screen: "Bench", operations: [
      { op: "moveItemBy", item: "Plate", dx: -25, dy: 0 },
    ] } });
    expect(result.diagnostics).toEqual([]);
    expect(result.source).toBe(source.replace("Left: 5 #", "Left: -20 #"));
    expect(result.triggerModule).toBe(files.triggerModule);
    expect(projectWorkspace(result.source).width).toBe(300);
  });

  it("keeps outliers inspectable without mutating the read-only projection", () => {
    const screen = projectWorkspace(workspaceSource({ left: 812, top: -655 }));
    expect(screen).toMatchObject({ width: 300, height: 480 });
    expect(screen.root.children[0]?.children[0]?.geometry).toMatchObject({ x: 812, y: -655 });
  });

  it("preserves an oversized object that cannot be translated into the workspace", () => {
    const screen = projectWorkspace(workspaceSource({ width: 901 }));
    expect(screen.width).toBe(300);
    expect(screen.root.children[0]?.children[0]?.geometry?.width).toBe(901);
  });
});
