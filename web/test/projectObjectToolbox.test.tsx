// @vitest-environment jsdom

import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import type { OpenedBundle } from "../src/bundle";
import {
  COMPONENT_DRAG_MIME, ProjectObjectSettings, ProjectObjectTools, projectObjects, resolveDroppedPlacement, type Placement,
} from "../src/components/ProjectObjectTools";
import { editScreenJson } from "../src/editor/cliBridge";
import { projectVciScreen } from "../src/editor/projection";
import { editScreen, type ScreenEditOperation } from "../src/editor/screenEdits";
import { ProjectTextFontEditor } from "../src/components/ProjectTextFontEditor";
import type { ScreenView } from "../src/generated/types";
import type { RenderPoint } from "../src/render/normalize";

function createFixtureBundle(): { bundle: OpenedBundle; screen: ScreenView } {
  const screen: ScreenView = {
    name: "Overview",
    sourcePath: "Screens/Overview.screen.hmi.yml",
    width: 800,
    height: 600,
    diagnostics: [],
    root: {
      id: "root",
      name: "Overview",
      objectType: "HmiScreen",
      kind: "screen",
      visible: true,
      faceplateType: null,
      properties: {},
      geometry: null,
      children: [
        {
          id: "layer-0",
          name: "Layer_0",
          objectType: "HmiLayerPart",
          kind: "layer",
          visible: true,
          faceplateType: null,
          properties: {},
          geometry: null,
          children: [],
        },
      ],
    },
  };
  const bundle: OpenedBundle = {
    rootName: "toolbox-test",
    manifest: {
      schemaVersion: "0.1",
      name: "Toolbox Test",
      createdAt: "2026-01-01T00:00:00Z",
      source: { tiaVersion: "V21.1", project: null, hmiDevice: null, deviceType: "PcRuntime" },
      languages: ["en-US"],
      registry: null,
      contents: { screens: ["screens/Overview.json"], faceplates: [], scenarios: [] },
    },
    screens: [screen],
    faceplates: new Map(),
    graphics: null,
    lists: null,
    tagTables: [],
    scenarios: [],
    inventory: null,
    entries: new Map(),
    sourceDiagnostics: [],
    graphicsDiagnostics: [],
    listDiagnostics: [],
    screenLibraries: new Map(),
    scriptCatalog: {
      screens: new Map(),
      faceplates: new Map(),
      globals: new Map(),
      modules: new Map(),
      diagnostics: [],
      apiInventory: { totals: [], scripts: [], willStopBySource: new Map() },
      roleNames: [],
    },
  };
  return { bundle, screen };
}

function setInputValue(input: HTMLInputElement, value: string): void {
  const descriptor = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value");
  if (descriptor?.set) descriptor.set.call(input, value);
  input.dispatchEvent(new Event("input", { bubbles: true }));
}

describe("ProjectTextFontEditor language choices", () => {
  it.each(["fonts", "texts"])("uses the only captured library (%s) before the project languages", (captured) => {
    const { bundle, screen } = createFixtureBundle();
    const texts = new Map<string, Record<string, string>>();
    const fonts = new Map<string, Record<string, string>>();
    if (captured === "fonts") fonts.set("FontLibrary.Face", { "pl-PL": "Arial;26;0;0;0;400" });
    else texts.set("TextLibrary.Caption", { "pl-PL": "Pompa" });
    const screenLibraries = new Map([[screen.sourcePath, { texts, fonts }]]);
    const container = document.createElement("div");
    container.innerHTML = renderToStaticMarkup(
      <ProjectTextFontEditor bundle={{ ...bundle, screenLibraries }} screen={screen} disabled={false}
        selected={[{
          node: { ...screen.root, id: "pump", name: "Pump", objectType: "HmiButton", kind: "item", children: [] },
          target: { item: "Pump", layer: "Layer_0" }, depth: 0, parent: "layer-0",
        }]} onEdit={vi.fn()} />,
    );
    expect(container.querySelector('form[aria-label="Text"] label')?.textContent).toBe("Text · pl-PL");
    expect(container.querySelector("legend")?.textContent).toBe("pl-PL");
  });
});

it("applies the same coordinates from the move form, absolute CLI move and scalar CLI edit", () => {
  const source = `#Version: 2.0
Screens:
  Demo:
    ObjectType: HmiScreen
    Layers:
      L:
        ObjectType: HmiLayerPart
        Items:
          Box: { ObjectType: HmiRectangle, Left: 12, Top: 20, Width: 40, Height: 20 }
`;
  const project = (yaml: string) => projectObjects(projectVciScreen({
    sourcePath: "Screens/Demo.screen.hmi.yml", source: yaml,
  }))[0]!;
  const container = document.body.appendChild(document.createElement("div"));
  const root = createRoot(container);
  const operations: ScreenEditOperation[] = [];
  try {
    flushSync(() => root.render(
      <ProjectObjectSettings object={project(source)} disabled={false} onEdit={(op) => operations.push(op)} />,
    ));
    const form = container.querySelector<HTMLFormElement>('form[aria-label="Move selected object"]')!;
    form.querySelector<HTMLInputElement>('[name="dx"]')!.value = "28";
    form.querySelector<HTMLButtonElement>("button")!.click();
    expect(operations).toEqual([{ op: "moveItemBy", item: "Box", layer: "L", dx: 28, dy: 0 }]);
    const moved = editScreen({ source, batch: { screen: "Demo", operations } });
    expect(moved.diagnostics).toEqual([]);
    expect(project(moved.source).node.geometry).toMatchObject({ x: 40, y: 20, width: 40, height: 20 });
    for (const operation of [
      { op: "moveItem", item: "Box", left: 40 },
      { op: "setProperty", item: "Box", property: "Left", value: 40 },
    ]) {
      const request = { source, batch: { screen: "Demo", operations: [operation] } };
      expect(JSON.parse(editScreenJson(JSON.stringify(request)))).toMatchObject({ source: moved.source, diagnostics: [] });
    }
  } finally {
    root.unmount();
    container.remove();
  }
});

describe("ProjectObjectTools visual component toolbox", () => {
  it("renders categorized components, filters by search, and resets empty state", () => {
    const { bundle, screen } = createFixtureBundle();
    const container = document.body.appendChild(document.createElement("div"));
    const root = createRoot(container);
    try {
      flushSync(() => root.render(
        <ProjectObjectTools
          bundle={bundle}
          screen={screen}
          objects={[]}
          disabled={false}
          placing={false}
          onPlace={vi.fn()}
          onArm={vi.fn()}
          onCancel={vi.fn()}
        />,
      ));

      expect(container.textContent).toContain("Shapes");
      expect(container.textContent).toContain("Text & Display");
      expect(container.textContent).toContain("Controls");
      expect(container.textContent).toContain("Containers");

      const search = container.querySelector<HTMLInputElement>('input[type="search"]')!;
      expect(search.getAttribute("aria-label")).toBe("Filter components");

      flushSync(() => setInputValue(search, "slider"));
      const filteredGroups = container.querySelector(".project-toolbox__groups")?.textContent ?? "";
      expect(filteredGroups).toContain("Slider");
      expect(filteredGroups).not.toContain("Rectangle");

      flushSync(() => setInputValue(search, "nonexistent-widget"));
      expect(container.textContent).toContain("No components match");
      expect(container.querySelector(".project-toolbox__groups")).toBeNull();
      const clear = [...container.querySelectorAll("button")].find((btn) => btn.textContent?.trim() === "Clear filter")!;
      flushSync(() => clear.click());
      expect(container.querySelector(".project-toolbox__groups")?.textContent).toContain("Rectangle");
    } finally {
      root.unmount();
      container.remove();
    }
  });

  it("supports click-to-arm, double-click quick insert, and keyboard + insert at center", () => {
    const { bundle, screen } = createFixtureBundle();
    const armed: Placement[] = [];
    const placed: { placement: Placement; point: RenderPoint }[] = [];
    const container = document.body.appendChild(document.createElement("div"));
    const root = createRoot(container);
    try {
      flushSync(() => root.render(
        <ProjectObjectTools
          bundle={bundle}
          screen={screen}
          objects={[]}
          disabled={false}
          placing={false}
          onPlace={(placement, point) => placed.push({ placement, point })}
          onArm={(placement) => armed.push(placement)}
          onCancel={vi.fn()}
        />,
      ));

      const rectTile = [...container.querySelectorAll<HTMLButtonElement>(".project-toolbox__tile-main")]
        .find((button) => button.textContent?.includes("Rectangle"))!;
      flushSync(() => rectTile.click());
      expect(armed).toHaveLength(1);
      expect(armed[0]).toMatchObject({ type: "HmiRectangle", layer: "Layer_0", name: "Rectangle" });

      flushSync(() => rectTile.dispatchEvent(new MouseEvent("dblclick", { bubbles: true })));
      expect(placed).toHaveLength(1);
      expect(placed[0]).toMatchObject({
        placement: { type: "HmiRectangle", layer: "Layer_0", name: "Rectangle" },
        point: { x: 400, y: 300 },
      });

      const addButton = container.querySelector<HTMLButtonElement>('button[aria-label="Insert Button at center"]')!;
      flushSync(() => addButton.click());
      expect(placed).toHaveLength(2);
      expect(placed[1]).toMatchObject({
        placement: { type: "HmiButton", layer: "Layer_0", name: "Button" },
        point: { x: 400, y: 300 },
      });
    } finally {
      root.unmount();
      container.remove();
    }
  });

  it("writes drag payload and resolves valid dropped components", () => {
    const { bundle, screen } = createFixtureBundle();
    const transferred = new Map<string, string>();
    const container = document.body.appendChild(document.createElement("div"));
    const root = createRoot(container);
    try {
      flushSync(() => root.render(
        <ProjectObjectTools
          bundle={bundle}
          screen={screen}
          objects={[]}
          disabled={false}
          placing={false}
          onPlace={vi.fn()}
          onArm={vi.fn()}
          onCancel={vi.fn()}
        />,
      ));

      const circleTile = [...container.querySelectorAll<HTMLButtonElement>(".project-toolbox__tile-main")]
        .find((button) => button.textContent?.includes("Circle"))!;
      const dragEvent = new Event("dragstart", { bubbles: true, cancelable: true }) as Event & {
        dataTransfer: { setData: (format: string, data: string) => void; effectAllowed: string };
      };
      dragEvent.dataTransfer = {
        setData: (format: string, data: string) => { transferred.set(format, data); },
        effectAllowed: "",
      };
      flushSync(() => circleTile.dispatchEvent(dragEvent));

      const payload = JSON.parse(transferred.get(COMPONENT_DRAG_MIME) ?? "{}") as { type: string; layer: string };
      expect(payload).toEqual({ type: "HmiCircle", layer: "Layer_0" });
      expect(resolveDroppedPlacement(payload, bundle, [], "Layer_0")).toMatchObject({
        type: "HmiCircle",
        layer: "Layer_0",
        name: "Circle",
      });
      expect(resolveDroppedPlacement({ type: "HmiGroup", layer: "Layer_0" }, bundle, [], "Layer_0")).toBeNull();
    } finally {
      root.unmount();
      container.remove();
    }
  });
});
