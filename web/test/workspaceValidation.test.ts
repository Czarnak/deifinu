import { describe, expect, it } from "vitest";
import { editScreen, type ScreenEditOperation } from "../src/editor/screenEdits";
import { workspaceSource } from "./screenWorkspaceFixture";

function edit(operations: ScreenEditOperation[], source = workspaceSource()) {
  return editScreen({ source, eventModule: "// leave intact", batch: { screen: "Bench", operations } });
}

describe("workspace edit validation", () => {
  it.each<ScreenEditOperation>([
    { op: "moveItem", item: "Plate", left: -301 },
    { op: "moveItemBy", item: "Plate", dx: 302, dy: 0 },
    { op: "resizeItem", item: "Plate", width: 596, height: 476 },
    { op: "setProperty", item: "Plate", property: "Top", value: 485 },
    { op: "setScreenProperties", width: 100 },
    { op: "addItem", type: "HmiRectangle", name: "Extra", set: { Left: 590, Top: 10, Width: 20, Height: 20 } },
  ])("rejects $op beyond the outer edge without applying earlier operations", (operation) => {
    const result = edit([{ op: "moveItemBy", item: "Spare", dx: 1, dy: 0 }, operation]);
    expect(result.diagnostics).toContainEqual(expect.objectContaining({ code: "workspace_limit", severity: "error" }));
    expect(result.source).toBe(workspaceSource());
    expect(result.eventModule).toBe("// leave intact");
  });

  it("checks a transformed descendant that protrudes past its parent's legal edge", () => {
    const result = edit([{ op: "moveItemBy", item: "Assembly", dx: -500, dy: 0 }]);
    expect(result.diagnostics).toContainEqual(expect.objectContaining({ code: "workspace_limit" }));
    expect(result.source).toBe(workspaceSource());
  });

  it("checks only the final state and permits exact contact and ordinary overhangs", () => {
    const result = edit([
      { op: "moveItemBy", item: "Plate", dx: 400, dy: 0 },
      { op: "moveItemBy", item: "Plate", dx: -99, dy: 0 },
    ]);
    expect(result.diagnostics).toEqual([]);
    expect(result.source).toContain("Left: 306 #");
    expect(edit([{ op: "setScreenProperties", height: 400 }]).diagnostics).toEqual([]);
  });

  it("preserves unrelated legacy outliers but refuses new copies and worse positions", () => {
    const source = workspaceSource({ left: 700 });
    expect(edit([{ op: "moveItemBy", item: "Spare", dx: -30, dy: 0 }], source).diagnostics).toEqual([]);
    for (const op of [
      { op: "copyItem", item: "Plate", name: "Copy" },
      { op: "moveItemBy", item: "Plate", dx: 20, dy: 0 },
    ] as const) {
      expect(edit([op], source).diagnostics[0]?.code).toBe("workspace_limit");
    }
    expect(edit([{ op: "moveItem", item: "Plate", left: 306 }], source).diagnostics).toEqual([]);
  });

  it("checks each known axis even with missing screen and object dimensions", () => {
    const source = workspaceSource().replace("Height: 480", "").replace("Height: 476", "");
    expect(edit([{ op: "moveItem", item: "Plate", left: -301 }], source).diagnostics[0]?.code).toBe("workspace_limit");
    expect(edit([{ op: "moveItem", item: "Plate", left: 307 }], source).diagnostics[0]?.code).toBe("workspace_limit");
    expect(edit([{ op: "moveItem", item: "Plate", left: 306 }], source).diagnostics).toEqual([]);
    const anchor = workspaceSource().replace("Width: 294", "").replace("Height: 476", "");
    expect(edit([{ op: "moveItem", item: "Plate", top: -481 }], anchor).diagnostics[0]?.code).toBe("workspace_limit");
  });

  it("uses the named screen for direct edits, including headerless and multi-screen documents", () => {
    const source = workspaceSource().replace("#Version: 2.0\n", "").replace("Screens:", "Screens:\n  Other: { ObjectType: HmiScreen }");
    expect(edit([{ op: "moveItem", item: "Plate", left: 306 }], source).diagnostics).toEqual([]);
    expect(edit([{ op: "moveItem", item: "Plate", left: 307 }], source).diagnostics[0]?.code).toBe("workspace_limit");
  });
});
