// @vitest-environment jsdom

import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ScreenInspector } from "../src/components/ScreenInspector";
import { rootScriptInstance } from "../src/components/scriptScene";
import type { Bundle, ScreenView } from "../src/generated/types";
import { createLiveResolver } from "../src/render/bindings";
import { TagStore } from "../src/render/bindings/tagStore";
import { normalizeScreen } from "../src/render/normalize";
import { readScriptCatalog } from "../src/scripts/scriptCatalog";
import { ScriptSession, type ScriptUiOrigin } from "../src/scripts/scriptSession";
import type { ScriptUiEffect } from "../src/scripts/scriptWorkerProtocol";

function screen(name: string, folder = "Screens", children: ScreenView["root"]["children"] = []): ScreenView {
  return {
    name,
    sourcePath: `${folder}/${name}.screen.hmi.yml`,
    width: 120,
    height: 80,
    root: {
      id: `${name}-root`, name, objectType: "Screen", kind: "screen", visible: true,
      properties: {}, faceplateType: null, geometry: null, children,
    },
    diagnostics: [],
  };
}

const demo = screen("Demo", "Screens", [{
  id: "Window", name: "Window", objectType: "HmiScreenWindow", kind: "item", visible: true,
  properties: { Screen: "Initial" }, faceplateType: null,
  geometry: { kind: "box", x: 0, y: 0, width: 100, height: 60, points: null }, children: [],
}]);
const other = screen("Other");
const remoteDuplicate = screen("Duplicate", "Screens/Remote");
const screens = [demo, screen("Initial"), other, screen("Duplicate"), remoteDuplicate];
const languages = ["en-US", "de-DE"];
const demoOrigin = { instanceKey: rootScriptInstance, sourcePath: demo.sourcePath };

function openPopup(overrides: Partial<Extract<ScriptUiEffect, { kind: "openPopup" }>> = {}): ScriptUiEffect {
  return {
    kind: "openPopup", screen: other.name, name: "Details", toggleOpen: false,
    caption: "Details", left: 0, top: 0, hideCloseButton: false, ...overrides,
  };
}

async function mountInspector() {
  const companion = "source/Screens/Demo.screen.VirtualEventModule.hmi.js";
  const manifest: Bundle = {
    schemaVersion: "0.2", name: "Example", createdAt: "2026-01-01T00:00:00Z",
    source: { tiaVersion: "V21.1", project: null, hmiDevice: null, deviceType: null },
    languages: [], registry: null,
    contents: { screens: [], scenarios: [], sources: [companion], faceplates: [] },
  };
  const entries = new Map([[companion, {
    path: companion, read: () => Promise.resolve("export function OnLoaded() {}"),
  }]]);
  const catalog = await readScriptCatalog(manifest, screens, new Map(), entries);
  const model = { screens: screens.map((view) => normalizeScreen(view, languages)), faceplates: new Map() };
  const store = new TagStore([], "en-US");
  const live = createLiveResolver(store);
  const routeHandlers = vi.spyOn(ScriptSession.prototype, "setUiEffectHandler");
  const placements = vi.spyOn(ScriptSession.prototype, "setInstances");
  const mount = document.createElement("div");
  document.body.append(mount);
  const root = createRoot(mount);
  const dispose = () => {
    root.unmount();
    mount.remove();
  };
  try {
    flushSync(() => root.render(<ScreenInspector screens={screens} model={model} live={live} scriptCatalog={catalog} />));
  } catch (error) {
    dispose();
    throw error;
  }
  return {
    mount, store, dispose,
    route(effects: readonly ScriptUiEffect[], origin: ScriptUiOrigin = demoOrigin) {
      const handler = routeHandlers.mock.calls.at(-1)?.[0];
      if (!handler) throw new Error("ScreenInspector did not register a script UI handler.");
      return flushSync(() => handler(origin, effects));
    },
    instances: () => placements.mock.calls.at(-1)?.[0] ?? [],
    popups: () => [...mount.querySelectorAll<HTMLElement>("[data-script-popup]")],
  };
}

describe("ScreenInspector script routing", () => {
  let inspector: Awaited<ReturnType<typeof mountInspector>>;

  beforeEach(async () => {
    inspector = await mountInspector();
  });

  afterEach(() => {
    inspector?.dispose();
    vi.restoreAllMocks();
  });

  function windowScreen() {
    const root = inspector.instances().find(({ key }) => key === rootScriptInstance);
    return root?.snapshotItems?.("Window")?.items.find(({ name }) => name === "Window")?.values.Screen;
  }

  it("reports the screen name to scripts after a script changes a screen window", () => {
    expect(windowScreen()).toBe("Initial");
    expect(inspector.route([{ kind: "changeScreen", screen: other.sourcePath, window: "Window" }])).toEqual([]);
    expect(windowScreen()).toBe("Other");
    expect(inspector.instances()).toContainEqual(expect.objectContaining({ sourcePath: other.sourcePath }));
  });

  it("keeps the path when the short name resolves to a different screen from the window owner", () => {
    expect(inspector.route([openPopup({ screen: remoteDuplicate.sourcePath })])).toEqual([]);
    const [popup] = inspector.popups();
    const popupKey = popup?.dataset.scriptPopup;
    if (!popupKey) throw new Error("ScreenInspector did not open the caller's popup.");
    expect(inspector.route([{ kind: "changeScreen", screen: "Duplicate", window: "/Window" }], {
      instanceKey: popupKey, sourcePath: remoteDuplicate.sourcePath,
    })).toEqual([]);
    expect(windowScreen()).toBe(remoteDuplicate.sourcePath);
    expect(inspector.instances().filter(({ key }) => key !== popupKey)).toContainEqual(expect.objectContaining({
      sourcePath: remoteDuplicate.sourcePath,
    }));
  });

  it("changes the root screen when the window path is empty", () => {
    expect(inspector.route([{ kind: "changeScreen", screen: "Other", window: "" }])).toEqual([]);
    expect(inspector.instances()).toContainEqual(expect.objectContaining({
      key: rootScriptInstance, sourcePath: other.sourcePath,
    }));
    expect(inspector.mount.querySelector("[data-render-screen]")?.getAttribute("data-render-screen")).toBe(other.sourcePath);
  });

  const invalidRoutes = [
    { effect: { kind: "changeScreen", screen: "Missing", window: "" }, code: "screen-not-in-bundle" },
    { effect: { kind: "changeScreen", screen: "Other", window: "Missing" }, code: "screen-window-not-found" },
    { effect: openPopup({ name: "Bad/Name" }), code: "invalid-popup-name" },
    { effect: openPopup({ parentScreenPath: "/Missing/Screen" }), code: "popup-parent-not-found" },
    { effect: { kind: "closePopup", path: "/Missing" }, code: "popup-not-found" },
    { effect: { kind: "language", lcid: 99999 }, code: "unknown-language" },
    { effect: { kind: "focus", path: "Missing" }, code: "script-focus-target" },
  ] satisfies { effect: ScriptUiEffect; code: string }[];

  it.each(invalidRoutes)("reports $code without changing the viewer", ({ effect, code }) => {
    expect(inspector.route([effect])).toEqual([expect.objectContaining({ code })]);
    expect(inspector.instances()).toContainEqual(expect.objectContaining({
      key: rootScriptInstance, sourcePath: demo.sourcePath,
    }));
    expect(windowScreen()).toBe("Initial");
    expect(inspector.popups()).toEqual([]);
    expect(inspector.store.language).toBe("en-US");
  });

  it("keeps a repeated popup open unless toggleOpen is set", () => {
    expect(inspector.route([openPopup()])).toEqual([]);
    const [popup] = inspector.popups();
    expect(popup?.getAttribute("aria-label")).toBe("Details");
    expect(inspector.route([openPopup({ screen: "Initial", caption: "Different" })])).toEqual([]);
    expect(inspector.popups()).toEqual([popup]);
    expect(popup?.getAttribute("aria-label")).toBe("Details");
    expect(inspector.route([openPopup({ toggleOpen: true })])).toEqual([]);
    expect(inspector.popups()).toEqual([]);
  });

  it("closes a popup by its path", () => {
    expect(inspector.route([openPopup(), openPopup({ name: "Remaining", caption: "Remaining" })])).toEqual([]);
    expect(inspector.popups()).toHaveLength(2);
    expect(inspector.route([{ kind: "closePopup", path: "/Details" }])).toEqual([]);
    expect(inspector.popups().map((popup) => popup.getAttribute("aria-label"))).toEqual(["Remaining"]);
  });

  it("applies a language whose LCID is in the caller's screen", () => {
    expect(inspector.route([{ kind: "language", lcid: 1031 }])).toEqual([]);
    expect(inspector.store.language).toBe("de-DE");
  });

  it("ignores an origin whose screen has been replaced", () => {
    expect(inspector.route([{ kind: "changeScreen", screen: "Other", window: "" }])).toEqual([]);
    expect(inspector.route([openPopup(), { kind: "language", lcid: 1031 }])).toEqual([]);
    expect(inspector.popups()).toEqual([]);
    expect(inspector.store.language).toBe("en-US");
  });
});
