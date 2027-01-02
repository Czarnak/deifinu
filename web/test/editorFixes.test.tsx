// @vitest-environment jsdom

import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import { describe, expect, it, vi } from "vitest";
import { readBundle, type BundleEntry, type OpenedBundle } from "../src/bundle";
import { ProjectArrangeTools } from "../src/components/ProjectArrangeTools";
import { ProjectObjectTools, resolveDroppedPlacement, type RegistryFaceplateOption } from "../src/components/ProjectObjectTools";
import { ProjectScreenEditor } from "../src/components/ProjectScreenEditor";
import { planEmbedRegistryFaceplate } from "../src/editor/projectFaceplates";
import { planProjectScreenEdits } from "../src/editor/projectScreenEdits";
import { projectVciScreen } from "../src/editor/projection";
import type { ScreenEditOperation } from "../src/editor/screenEdits";
import type { Bundle, ScreenView } from "../src/generated/types";
import type { RegistryFaceplatePackage } from "../src/transport/faceplateRegistry";

const encoder = new TextEncoder();

function toBase64(text: string): string {
  const bytes = encoder.encode(text);
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary);
}

function makeEntry(path: string, bytes: Uint8Array<ArrayBuffer>): BundleEntry {
  const decoder = new TextDecoder();
  return {
    path,
    read: () => Promise.resolve(decoder.decode(bytes)),
    readBytes: () => Promise.resolve(bytes),
    byteLength: () => Promise.resolve(bytes.byteLength),
  };
}

function makeTextEntry(path: string, text: string): BundleEntry {
  return makeEntry(path, encoder.encode(text));
}

function makeProjectEntries(options?: {
  screens?: { name: string; sourcePath: string; source: string }[];
  schemaVersion?: Bundle["schemaVersion"];
}): { entries: BundleEntry[]; manifest: Bundle; views: { viewPath: string; screen: ScreenView }[] } {
  const screens = options?.screens ?? [
    {
      name: "Main",
      sourcePath: "HMI_RT_1/Screens/Main.screen.hmi.yml",
      source: `#Version: 2.0
Screens:
  Main:
    ObjectType: HmiScreen
    Width: 800
    Height: 600
    Layers:
      Layer_0:
        ObjectType: HmiLayerPart
        Items:
          Win: { ObjectType: HmiScreenWindow, Left: 10, Top: 10, Width: 300, Height: 200 }
          Box: { ObjectType: HmiRectangle, Left: 400, Top: 10, Width: 100, Height: 60 }
`,
    },
    {
      name: "Detail",
      sourcePath: "HMI_RT_1/Screens/Detail.screen.hmi.yml",
      source: `#Version: 2.0
Screens:
  Detail:
    ObjectType: HmiScreen
    Width: 800
    Height: 600
    Layers:
      Layer_0:
        ObjectType: HmiLayerPart
        Items: {}
`,
    },
    {
      name: "OtherPanel",
      sourcePath: "HMI_RT_2/Screens/OtherPanel.screen.hmi.yml",
      source: `#Version: 2.0
Screens:
  OtherPanel:
    ObjectType: HmiScreen
    Width: 800
    Height: 600
    Layers:
      Layer_0:
        ObjectType: HmiLayerPart
        Items: {}
`,
    },
  ];

  const views = screens.map(({ sourcePath, source }) => ({
    viewPath: `screens/${sourcePath.replace(/[/\\]/g, "_")}.json`,
    screen: projectVciScreen({ sourcePath, source }),
  }));
  const manifest: Bundle = {
    schemaVersion: options?.schemaVersion ?? "0.2",
    name: "Editor Fixes Test",
    createdAt: "2026-01-01T00:00:00Z",
    source: { tiaVersion: "V21.1", project: null, hmiDevice: null, deviceType: "PcRuntime" },
    languages: ["en-US"],
    registry: null,
    contents: {
      screens: views.map(({ viewPath }) => viewPath),
      faceplates: [],
      scenarios: [],
      sources: screens.map(({ sourcePath }) => `source/${sourcePath}`),
    },
  };
  const entries: BundleEntry[] = [
    makeTextEntry("bundle.json", JSON.stringify(manifest, null, 2)),
    ...screens.map(({ sourcePath, source }) => makeTextEntry(`source/${sourcePath}`, source)),
    ...views.map(({ viewPath, screen }) => makeTextEntry(viewPath, JSON.stringify(screen))),
  ];
  return { entries, manifest, views };
}

function makeFlatFaceplatePackage(hash = "a".repeat(64)): RegistryFaceplatePackage {
  const definition = {
    schemaVersion: "0.2",
    type: "Pump",
    version: "1.0.0",
    compiledName: "Pump_V_1_0_0",
    contentHash: hash,
    versionGuid: null,
    source: "compiled-rdf",
    faceplate: {
      objectType: "HmiFaceplateType",
      properties: { Width: 200, Height: 120 },
      children: [],
    },
    interface: [],
    localTags: [],
    scriptModules: [],
  };
  return {
    registryName: "SharedRegistry",
    root: { containedType: "Pump_V_1_0_0", contentHash: hash },
    entries: [
      {
        type: "Pump",
        version: "1.0.0",
        containedType: "Pump_V_1_0_0",
        contentHash: hash,
        versionGuid: null,
        children: [],
        files: [{ relativePath: "definition.json", base64: toBase64(JSON.stringify(definition)) }],
      },
    ],
  };
}

describe("editor delete and rename UI", () => {
  it("renders Delete selected in ProjectArrangeTools and triggers callback", () => {
    const { views } = makeProjectEntries();
    const screen = views[0]!.screen;
    const box = screen.root.children[0]!.children.find(({ name }) => name === "Box")!;
    const onDelete = vi.fn();
    const container = document.body.appendChild(document.createElement("div"));
    const root = createRoot(container);
    try {
      flushSync(() => root.render(
        <ProjectArrangeTools
          screen={screen}
          objects={[{ target: { item: "Box", layer: "Layer_0" }, node: box, depth: 0, parent: screen.root.children[0]!.id }]}
          selected={[{ target: { item: "Box", layer: "Layer_0" }, node: box, depth: 0, parent: screen.root.children[0]!.id }]}
          clipboardCount={0}
          canPaste={false}
          disabled={false}
          onEdit={vi.fn()}
          onSelect={vi.fn()}
          onAlign={vi.fn()}
          onCopy={vi.fn()}
          onPaste={vi.fn()}
          onDelete={onDelete}
        />,
      ));
      const button = [...container.querySelectorAll("button")].find((btn) => btn.textContent?.includes("Delete selected"));
      expect(button).toBeTruthy();
      flushSync(() => button!.click());
      expect(onDelete).toHaveBeenCalledTimes(1);
    } finally {
      root.unmount();
      container.remove();
    }
  });

  it("emits deleteItem and renameItem from ProjectScreenEditor inspector header and Delete key", async () => {
    const { entries, views } = makeProjectEntries();
    const loaded = await readBundle(entries);
    expect(loaded.ok).toBe(true);
    if (!loaded.ok) return;

    const edits: ScreenEditOperation[][] = [];
    const container = document.body.appendChild(document.createElement("div"));
    const root = createRoot(container);
    try {
      flushSync(() => root.render(
        <ProjectScreenEditor
          bundle={loaded.bundle}
          draftViews={new Set()}
          selected={views[0]!.viewPath}
          disabled={false}
          onSelect={vi.fn()}
          onScreenCommand={vi.fn()}
          onEdit={(_target, ops) => edits.push([...ops])}
          onPreviewSeries={vi.fn(() => Promise.resolve([]))}
        />,
      ));

      // Switch to Layers tab and select Box
      flushSync(() => container.querySelector<HTMLButtonElement>("#left-tab-layers")!.click());
      const boxBtn = [...container.querySelectorAll("button")].find((btn) => btn.textContent?.includes("Box"))!;
      flushSync(() => boxBtn.click());

      // Rename object via inspector header button + inline form
      const renameBtn = container.querySelector<HTMLButtonElement>('button[aria-label="Rename object"]')!;
      flushSync(() => renameBtn.click());
      const input = container.querySelector<HTMLInputElement>('form[aria-label="Rename object"] input[name="objectName"]')!;
      input.value = "BoxRenamed";
      flushSync(() => container.querySelector<HTMLFormElement>('form[aria-label="Rename object"]')!.dispatchEvent(
        new Event("submit", { bubbles: true, cancelable: true }),
      ));
      expect(edits[0]).toEqual([{ op: "renameItem", item: "Box", layer: "Layer_0", name: "BoxRenamed" }]);

      // Delete object via Delete button
      const deleteBtn = container.querySelector<HTMLButtonElement>('button[aria-label="Delete selected"]')!;
      flushSync(() => deleteBtn.click());
      expect(edits[1]).toEqual([{ op: "deleteItem", item: "Box", layer: "Layer_0" }]);

      // Delete object via Delete key on editor container
      flushSync(() => container.querySelector(".project-editor")!.dispatchEvent(
        new KeyboardEvent("keydown", { key: "Delete", bubbles: true, cancelable: true }),
      ));
      expect(edits[2]).toEqual([{ op: "deleteItem", item: "Box", layer: "Layer_0" }]);
    } finally {
      root.unmount();
      container.remove();
    }
  });
});

describe("HmiScreenWindow target Screen picker", () => {
  async function renderInspector(prepare?: (bundle: OpenedBundle) => void) {
    const { entries, views } = makeProjectEntries();
    const loaded = await readBundle(entries);
    if (!loaded.ok) throw new Error("Failed to load screen window fixture");
    prepare?.(loaded.bundle);
    const emitted: ScreenEditOperation[][] = [];
    const container = document.body.appendChild(document.createElement("div"));
    const root = createRoot(container);
    const render = (disabled: boolean) => flushSync(() => root.render(
      <ProjectScreenEditor
        bundle={loaded.bundle}
        draftViews={new Set()}
        selected={views[0]!.viewPath}
        disabled={disabled}
        onSelect={vi.fn()}
        onScreenCommand={vi.fn()}
        onEdit={(_target, ops) => emitted.push([...ops])}
        onPreviewSeries={vi.fn(() => Promise.resolve([]))}
      />,
    ));
    render(false);
    flushSync(() => container.querySelector<HTMLButtonElement>("#left-tab-layers")!.click());
    const selectObject = (name: string, extend = false) => flushSync(() =>
      [...container.querySelectorAll<HTMLButtonElement>("#left-panel-layers button")]
        .find((btn) => btn.textContent?.includes(name))!
        .dispatchEvent(new MouseEvent("click", { bubbles: true, shiftKey: extend })));
    selectObject("Win");
    const inspector = container.querySelector<HTMLElement>(".project-editor__inspector")!;
    return { container, inspector, emitted, render, selectObject, dispose: () => { root.unmount(); container.remove(); } };
  }

  it("keeps both duplicate targets unavailable in the object list", async () => {
    const { container, inspector, selectObject, dispose } = await renderInspector((bundle) => {
      const layer = bundle.screens[0]!.root.children[0]!;
      const win = layer.children[0]!;
      const box = layer.children[1]!;
      box.children.push({ ...win, id: "another-window" });
    });
    try {
      const windows = [...container.querySelectorAll<HTMLButtonElement>(".project-editor__objects button")]
        .filter((button) => button.textContent?.includes("Win"));
      expect(windows).toHaveLength(2);
      expect(windows.every((button) => button.disabled && /ambiguous/i.test(button.title))).toBe(true);
      selectObject("Box");
      expect(inspector.textContent).not.toContain("Screen settings");
      const shape = container.querySelector<HTMLElement>("[data-render-item]")!;
      flushSync(() => shape.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, pointerId: 1, button: 0 })));
      expect(inspector.textContent).toContain("Ambiguous target");
      expect(inspector.textContent).toContain("Screen settings");
    } finally { dispose(); }
  });

  it("keeps the target above the tabs and applies a same-device screen immediately", async () => {
    const { inspector, emitted, render, selectObject, dispose } = await renderInspector();
    try {
      const select = [...inspector.querySelectorAll("label")]
        .find((label) => label.textContent?.includes("Target screen"))?.querySelector("select");
      if (!select) throw new Error("Missing target screen selector");
      expect(select.compareDocumentPosition(inspector.querySelector('[role="tablist"]')!))
        .toBe(Node.DOCUMENT_POSITION_FOLLOWING);
      expect(select.closest("details, .project-editor__inspector-scroll")).toBeNull();
      expect(select.selectedOptions[0]!.text).toBe("Choose a screen");
      expect([...select.options].map((opt) => opt.value)).toEqual(["", "Detail"]);
      expect(inspector.querySelector('[aria-label="Apply Screen"]')).toBeNull();

      select.focus();
      flushSync(() => {
        select.value = "Detail";
        select.dispatchEvent(new Event("change", { bubbles: true }));
      });
      expect(emitted).toEqual([[{ op: "setTypedProperty", item: "Win", layer: "Layer_0", path: ["Screen"], value: "Detail" }]]);
      render(true);
      expect(select.disabled).toBe(true);
      select.blur(); // Browsers drop focus when the workspace disables inputs during an edit.
      render(false);
      expect(document.activeElement).toBe(select);
      expect(select.value).toBe(""); // The host did not publish the change.
      flushSync(() => inspector.querySelector<HTMLButtonElement>("#inspector-tab-data")!.click());
      expect(inspector.contains(select)).toBe(true);
      selectObject("Box");
      expect(inspector.textContent).not.toContain("Target screen");
    } finally {
      dispose();
    }
  });

  it("only updates selected windows whose targets differ", async () => {
    const { inspector, emitted, selectObject, dispose } = await renderInspector((bundle) => {
      const box = bundle.screens[0]!.root.children[0]!.children[1]!;
      box.objectType = "HmiScreenWindow";
      box.properties.Screen = "Detail";
    });
    try {
      selectObject("Box", true);
      const select = inspector.querySelector<HTMLSelectElement>(".project-screen-target select")!;
      expect(select.selectedOptions[0]!.text).toBe("Mixed values");
      flushSync(() => {
        select.value = "Detail";
        select.dispatchEvent(new Event("change", { bubbles: true }));
      });
      expect(emitted).toEqual([[{ op: "setTypedProperty", item: "Win", layer: "Layer_0", path: ["Screen"], value: "Detail" }]]);
    } finally {
      dispose();
    }
  });

  it("explains how to create a target when the only other screen is on another device", async () => {
    const { container, inspector, dispose } = await renderInspector((bundle) => {
      bundle.screens.splice(1, 1);
      bundle.manifest.contents.screens.splice(1, 1);
    });
    try {
      expect(inspector.textContent).toContain("Target screen");
      expect(inspector.textContent).toContain("this device");
      const create = [...inspector.querySelectorAll("button")].find((button) => button.textContent === "New screen");
      flushSync(() => create!.click());
      expect(container.querySelector('form[aria-label="New screen"] input[name="screenName"]')).not.toBeNull();
    } finally {
      dispose();
    }
  });

  it("keeps dynamically bound targets read-only", async () => {
    const { inspector, dispose } = await renderInspector((bundle) => {
      bundle.screens[0]!.root.children[0]!.children[0]!.properties.Dynamics = { Screen: { Property: "Screen" } };
    });
    try {
      expect(inspector.textContent).toContain("Target screen");
      expect(inspector.textContent).toContain("dynamic binding");
      expect(inspector.querySelector('option[value="Detail"]')).toBeNull();
    } finally {
      dispose();
    }
  });

  it("validates Screen target against the same HMI device in planProjectScreenEdits", async () => {
    const { entries, views } = makeProjectEntries();
    const loaded = await readBundle(entries);
    expect(loaded.ok).toBe(true);
    if (!loaded.ok) return;

    const main = views[0]!;
    const changes = await planProjectScreenEdits(
      entries,
      main.screen,
      main.viewPath,
      [{ op: "setTypedProperty", item: "Win", layer: "Layer_0", path: ["Screen"], value: "Detail" }],
      loaded.bundle,
    );
    expect(changes.length).toBeGreaterThan(0);

    await expect(planProjectScreenEdits(
      entries,
      main.screen,
      main.viewPath,
      [{ op: "setTypedProperty", item: "Win", layer: "Layer_0", path: ["Screen"], value: "OtherPanel" }],
      loaded.bundle,
    )).rejects.toThrow("no screen named 'OtherPanel'");
  });
});

describe("registry faceplate embedding", () => {
  it("embeds a flat registry faceplate into a 0.2 project and passes readBundle", async () => {
    const { entries } = makeProjectEntries({ schemaVersion: "0.2" });
    const pkg = makeFlatFaceplatePackage();
    const embedded = await planEmbedRegistryFaceplate(entries, pkg);
    expect(embedded.token).toBe("Pump_V_1_0_0");
    expect(embedded.width).toBe(200);
    expect(embedded.height).toBe(120);

    const byPath = new Map(entries.map((entry) => [entry.path, entry]));
    for (const change of embedded.changes) {
      if (change.bytes) byPath.set(change.path, makeEntry(change.path, change.bytes));
      else byPath.delete(change.path);
    }
    const reopened = await readBundle([...byPath.values()]);
    expect(reopened.ok).toBe(true);
    if (!reopened.ok) return;
    expect(reopened.bundle.manifest.registry).toBe("SharedRegistry");
    expect(reopened.bundle.faceplates.size).toBe(1);

    // Re-embedding identical hash is a no-op
    const again = await planEmbedRegistryFaceplate([...byPath.values()], pkg);
    expect(again.changes).toEqual([]);

    // Conflicting hash for the same containedType is rejected
    await expect(planEmbedRegistryFaceplate([...byPath.values()], makeFlatFaceplatePackage("b".repeat(64))))
      .rejects.toThrow("different version of 'Pump_V_1_0_0'");
  });

  it("embeds a nested registry faceplate and upgrades bundle schema to 0.6", async () => {
    const { entries } = makeProjectEntries({ schemaVersion: "0.2" });
    const childHash = "c".repeat(64);
    const parentHash = "d".repeat(64);
    const childDef = {
      schemaVersion: "0.2", type: "Icon", version: "1.0.0", compiledName: "Icon_V_1_0_0",
      contentHash: childHash, versionGuid: null, source: "compiled-rdf",
      faceplate: { objectType: "HmiFaceplateType", properties: { Width: 40, Height: 40 }, children: [] },
      interface: [], localTags: [], scriptModules: [],
    };
    const parentDef = {
      schemaVersion: "0.2", type: "Valve", version: "1.0.0", compiledName: "Valve_V_1_0_0",
      contentHash: parentHash, versionGuid: null, source: "compiled-rdf",
      faceplate: { objectType: "HmiFaceplateType", properties: { Width: 180, Height: 90 }, children: [] },
      screenItems: [{ elementId: 42, type: "HmiFaceplateContainer", properties: { ContainedType: "Icon_V_1_0_0" } }],
      interface: [], localTags: [], scriptModules: [],
    };
    const pkg: RegistryFaceplatePackage = {
      registryName: "SharedRegistry",
      root: { containedType: "Valve_V_1_0_0", contentHash: parentHash },
      entries: [
        {
          type: "Valve", version: "1.0.0", containedType: "Valve_V_1_0_0", contentHash: parentHash, versionGuid: null,
          children: [{ itemId: "42", type: "Icon", version: "1.0.0", containedType: "Icon_V_1_0_0", contentHash: childHash }],
          files: [{ relativePath: "definition.json", base64: toBase64(JSON.stringify(parentDef)) }],
        },
        {
          type: "Icon", version: "1.0.0", containedType: "Icon_V_1_0_0", contentHash: childHash, versionGuid: null,
          children: [],
          files: [{ relativePath: "definition.json", base64: toBase64(JSON.stringify(childDef)) }],
        },
      ],
    };

    const embedded = await planEmbedRegistryFaceplate(entries, pkg);
    const byPath = new Map(entries.map((entry) => [entry.path, entry]));
    for (const change of embedded.changes) {
      if (change.bytes) byPath.set(change.path, makeEntry(change.path, change.bytes));
    }
    const reopened = await readBundle([...byPath.values()]);
    expect(reopened.ok).toBe(true);
    if (!reopened.ok) return;
    expect(reopened.bundle.manifest.schemaVersion).toBe("0.6");
    expect(reopened.bundle.manifest.producer).toBeTruthy();
    expect(reopened.bundle.manifest.contents.faceplates[0]?.children?.[0]?.itemId).toBe("42");
  });

  it("shows Registry faceplates in ProjectObjectTools and resolves dropped payloads", async () => {
    const { entries, views } = makeProjectEntries();
    const loaded = await readBundle(entries);
    expect(loaded.ok).toBe(true);
    if (!loaded.ok) return;

    const option: RegistryFaceplateOption = {
      registryId: "reg-1",
      containedType: "Pump_V_1_0_0",
      contentHash: "a".repeat(64),
      label: "Pump 1.0.0",
    };
    const dropped = resolveDroppedPlacement(
      { type: "HmiFaceplateContainer", layer: "Layer_0", registryFaceplate: option },
      loaded.bundle,
      [],
      "Layer_0",
      [option],
    );
    expect(dropped).toMatchObject({ type: "HmiFaceplateContainer", registryFaceplate: option });

    const container = document.body.appendChild(document.createElement("div"));
    const root = createRoot(container);
    try {
      flushSync(() => root.render(
        <ProjectObjectTools
          bundle={loaded.bundle}
          screen={views[0]!.screen}
          objects={[]}
          disabled={false}
          placing={false}
          registryFaceplates={[option]}
          registryName="SharedRegistry"
          onPickRegistry={vi.fn()}
          onPlace={vi.fn()}
          onArm={vi.fn()}
          onCancel={vi.fn()}
        />,
      ));
      expect(container.textContent).toContain("Registry faceplates");
      expect(container.textContent).toContain("Pump 1.0.0");
      expect(container.textContent).toContain("Change faceplate registry…");
    } finally {
      root.unmount();
      container.remove();
    }
  });
});
