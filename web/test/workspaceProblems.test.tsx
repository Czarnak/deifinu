// @vitest-environment jsdom

import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import type { OpenedBundle } from "../src/bundle/types";
import { ProjectProblems } from "../src/components/ProjectProblems";
import { projectVciScreen } from "../src/editor/projection";
import type { WorkspaceAdjustment } from "../src/editor/workspaceIntake";

function screen(device: string, left: number) {
  return projectVciScreen({
    sourcePath: device + "/Screens/Demo.screen.hmi.yml",
    source: `#Version: 2.0
Screens:
  Demo:
    ObjectType: HmiScreen
    Width: 100
    Height: 100
    Layers:
      Layer_0:
        ObjectType: HmiLayerPart
        Items:
          Lamp:
            ObjectType: HmiRectangle
            Left: ${left}
            Top: 10
            Width: 20
            Height: 20
`,
  });
}

function bundle(...screens: ReturnType<typeof screen>[]) {
  return {
    manifest: { contents: { screens: screens.map((_, i) => `screens/${i}.json`) } },
    screens, entries: new Map(), sourceDiagnostics: [],
  } as unknown as OpenedBundle;
}

it("keeps off-screen information separate and routes identically named items to their own views", async () => {
  const mount = document.createElement("div");
  const root = createRoot(mount);
  const show = vi.fn();
  try {
    const current = bundle(screen("First", -30), screen("Second", 250));
    flushSync(() => root.render(<ProjectProblems bundle={current} onShowBoundary={show} />));
    await vi.waitFor(() => expect(mount.querySelector("summary")?.textContent).toMatch(/1 warning.*1 info/i));
    expect(mount.textContent).toContain("First/Screens");
    expect(mount.textContent).toContain("Second/Screens");
    expect(mount.textContent).toContain("Outside the editing workspace");
    const buttons = mount.querySelectorAll("button");
    expect(buttons).toHaveLength(2);
    buttons[1]!.click();
    expect(show).toHaveBeenCalledWith("screens/1.json", { layer: "Layer_0", item: "Lamp" });
    const revised = bundle(screen("First", 0), screen("Second", -30));
    flushSync(() => root.render(<ProjectProblems bundle={revised} onShowBoundary={show} />));
    await vi.waitFor(() => expect(mount.querySelector("summary")?.textContent).toContain("1 info"));
    expect(mount.querySelector("summary")?.textContent).not.toContain("warning");
    expect(mount.querySelectorAll("button")).toHaveLength(1);
    expect(mount.textContent).not.toContain("First/Screens");
  } finally {
    root.unmount();
  }
});

it("retains the import event alongside current findings without guessing ambiguous navigation targets", async () => {
  const mount = document.createElement("div");
  const root = createRoot(mount);
  const view = screen("First", 90);
  const items = view.root.children[0]!.children;
  items.push({ ...items[0]!, id: "another" });
  const adjustments: WorkspaceAdjustment[] = [{
    sourcePath: view.sourcePath, screen: view.name, layer: "Layer_0", item: "Wide",
    before: { x: 210, y: 10, width: 150, height: 20 }, after: { x: 50, y: 10, width: 150, height: 20 },
    sides: ["right"], becameVisible: true, overlaps: ["Neighbor"],
  }];
  try {
    flushSync(() => root.render(<ProjectProblems bundle={bundle(view)} adjustments={adjustments} onShowBoundary={vi.fn()} />));
    await vi.waitFor(() => expect(mount.querySelector("summary")?.textContent).toContain("3 warnings"));
    expect(mount.textContent).toContain("(210, 10)");
    expect(mount.textContent).toContain("(50, 10)");
    expect(mount.textContent).toContain("150 × 20");
    expect(mount.textContent).toContain("Neighbor");
    expect(mount.textContent).toMatch(/became visible/i);
    expect(mount.textContent).toMatch(/ambiguous/i);
    expect(mount.querySelector("button:not(:disabled)")).toBeNull();
  } finally {
    root.unmount();
  }
});
