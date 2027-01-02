// @vitest-environment jsdom

import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, vi } from "vitest";
import { movedBounds, registerCanvasWorkspace, resizeGeometry } from "../src/components/canvasConstraints";
import { canvasNode, canvasResizeOperation, canvasSelectionMove } from "../src/components/projectCanvasGeometry";
import { ProjectObjectCanvas } from "../src/components/ProjectObjectCanvas";
import { boundaryFeedback, WorkspaceBoundaryOverlay } from "../src/components/WorkspaceBoundaryOverlay";
import { projectVciScreen } from "../src/editor/projection";
import { screenFindings } from "../src/editor/workspaceFindings";
import { normalizeScreen } from "../src/render/normalize";
import { buildViewScene } from "../src/render/view";
import { viewLayerId } from "../src/render/view/scene";

const sourcePath = "Demo/Runtime/Screens/Bench.screen.hmi.yml";
const fixture = readFileSync(resolve(import.meta.dirname, "../../tests/fixtures/screen-workspace", sourcePath), "utf8");
const plateTarget = { item: "Plate", layer: "Layer_0" };

function setup(source = fixture, hidden = false) {
  const view = projectVciScreen({ sourcePath, source });
  const screen = normalizeScreen(view, ["en-US"]);
  const visibility = new Map<string, boolean>();
  if (hidden) visibility.set(viewLayerId(screen.id, view.root.children[0]!.id), false);
  const scene = buildViewScene(screen, { screens: [screen], faceplates: new Map() }, new Map(), undefined,
    { mode: "editor", visibility });
  registerCanvasWorkspace(scene, view);
  return { scene, view, findings: screenFindings(view) };
}

it("keeps the outline width in display pixels and shades only clipped objects through the exterior mask", () => {
  const { scene, findings } = setup();
  const overlay = (scale: number) => renderToStaticMarkup(
    <WorkspaceBoundaryOverlay scene={scene} findings={findings} scale={scale} />,
  );
  const markup = overlay(2);
  expect(markup).toContain('viewBox="-300 -480 900 1440"');
  expect(markup).toContain('stroke-width="1"');
  expect(overlay(0.5)).toContain('stroke-width="4"');
  expect(markup).toContain("Plate. Clipped.");
  expect(markup).toContain("Spare. Off-screen.");
  expect(markup.match(/clip-path=/gu)).toHaveLength(1);
  const outside = markup.split("</clipPath>")[0]!;
  expect(outside).toContain('x="-300" y="-480" width="900" height="480"');
  expect(outside).toContain('x="-300" y="480" width="900" height="480"');
  expect(outside).toContain('x="-300" y="0" width="300" height="480"');
  expect(outside).toContain('x="300" y="0" width="300" height="480"');
});

it("locates a hidden selection without exposing the control, handles or ordinary boundary overlay", () => {
  const { scene, findings } = setup(fixture, true);
  const mount = document.createElement("div");
  const root = createRoot(mount);
  flushSync(() => root.render(
    <ProjectObjectCanvas scene={scene} findings={findings} showBoundaries={false} selected={[plateTarget]}
      grid={1} snap={false} disabled={false} select={vi.fn()} edit={vi.fn()} cancelPlacement={vi.fn()} revealRef={null} />,
  ));
  const markup = mount.innerHTML;
  root.unmount();
  expect(markup).toContain("data-hidden-selection");
  expect(markup).toContain("Hidden selection · Plate");
  expect(markup).toContain("stroke-dasharray");
  expect(markup).not.toContain("data-boundary-overlay");
  expect(markup).not.toMatch(/data-render-item|data-canvas-resize|data-canvas-point/u);
});

it("reports ambiguous pointer targets without starting a drag or editing the first match", () => {
  const { scene, findings } = setup(fixture.replace("Indicator:", "Plate:"));
  const nested = [...scene.byId.values()].find((node) => node.item.name === "Plate" && node.parentId)!;
  const mount = document.createElement("div");
  document.body.append(mount);
  const root = createRoot(mount);
  const select = vi.fn();
  const edit = vi.fn();
  const onDelete = vi.fn();
  try {
    flushSync(() => root.render(
      <ProjectObjectCanvas scene={scene} findings={findings} showBoundaries selected={[plateTarget]}
        isAmbiguous={({ item }) => item === "Plate"} grid={1} snap={false} disabled={false} select={select}
        edit={edit} onDelete={onDelete} cancelPlacement={vi.fn()} revealRef={null} />,
    ));
    const canvas = mount.querySelector<HTMLElement>("[data-project-canvas]")!;
    const shape = Array.from(canvas.querySelectorAll<HTMLElement>("[data-render-item]"))
      .find((element) => element.dataset.renderItem === nested.id)!;
    for (const type of ["pointerdown", "pointermove", "pointerup"]) {
      flushSync(() => shape.dispatchEvent(new PointerEvent(type, {
        bubbles: true, pointerId: 1, button: 0, clientX: type === "pointerdown" ? 5 : 50, clientY: 10,
      })));
      expect(canvas.querySelector(".project-canvas__ghost, [data-canvas-resize]")).toBeNull();
    }
    for (const key of ["ArrowRight", "Delete"])
      flushSync(() => canvas.dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, key })));
    expect(select).toHaveBeenCalledWith(plateTarget);
    expect(edit).not.toHaveBeenCalled();
    expect(onDelete).not.toHaveBeenCalled();
  } finally {
    root.unmount();
    mount.remove();
  }
});

it("reports the constrained preview edge distances without replacing the authored findings", () => {
  const { scene, view, findings } = setup();
  const plate = canvasNode(scene, { item: "Plate", layer: "Layer_0" })!;
  const [move] = canvasSelectionMove(scene, [plate], { x: -14, y: -7 }, null);
  const bounds = movedBounds(scene, [plate], move!.operation)!;
  expect(boundaryFeedback(bounds, scene.screen)).toBe("Past screen edge · left 9 px · top 2 px");
  const resize = canvasResizeOperation(scene, plate, { x: 4, y: 3 }, null)!;
  const shape = resizeGeometry(scene, plate.item, resize.outline)!;
  expect(boundaryFeedback(shape, scene.screen)).toBe("Past screen edge · right 3 px · bottom 4 px");
  expect(screenFindings(view)).toBe(findings);
  expect(findings[0]?.bounds).toEqual({ x: 5, y: 5, width: 294, height: 476 });
});
