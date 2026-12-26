// @vitest-environment jsdom

import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { BundleTagTable } from "../src/bundle";
import { ScreenInspector } from "../src/components/ScreenInspector";
import { rootScriptInstance } from "../src/components/scriptScene";
import type { Bundle, ScreenNode, ScreenView } from "../src/generated/types";
import { createLiveResolver } from "../src/render/bindings";
import { TagStore } from "../src/render/bindings/tagStore";
import { normalizeScreen } from "../src/render/normalize";
import type { ScreenSceneProps } from "../src/render/view";
import { readScriptCatalog } from "../src/scripts/scriptCatalog";
import { scriptPolicy } from "../src/scripts/scriptPolicy";
import { ScriptSession, type ScriptUiOrigin } from "../src/scripts/scriptSession";
import type { ScriptTagSnapshot } from "../src/scripts/scriptTagMirror";
import * as scriptTrust from "../src/scripts/scriptTrust";
import type { ScriptWorkerObserver } from "../src/scripts/scriptWorker";
import type { ScriptInvocation, ScriptInvocationReport, ScriptSliceOrigin, ScriptUiEffect } from "../src/scripts/scriptWorkerProtocol";

const recordedScenes = new Map<string, ScreenSceneProps>();

vi.mock("../src/render/view", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/render/view")>();
  return {
    ...actual,
    ScreenScene(props: ScreenSceneProps) {
      recordedScenes.set(props.scene.screen.sourcePath, props);
      return <actual.ScreenScene {...props} />;
    },
  };
});

vi.mock("../src/scripts/scriptWorker", async (importOriginal) => ({
  ...await importOriginal<typeof import("../src/scripts/scriptWorker")>(),
  get ScriptWorker() { return InspectorWorker; },
}));

const workers: InspectorWorker[] = [];

function report(enable = false): ScriptInvocationReport {
  const writes = enable ? [{ ref: enabledTag, path: enabledTag.path, previousValue: false, value: true }] : [];
  return { ok: true, value: true, effects: { writes, reads: [], problems: [], traces: [] } };
}

class InspectorWorker {
  readonly snapshots: ScriptTagSnapshot[] = [];
  readonly origins: ScriptSliceOrigin[] = [];
  readonly terminate = vi.fn();
  readonly setPaused = vi.fn(() => Promise.resolve());
  readonly dropContext = vi.fn(() => Promise.resolve());
  finishKeyDown?: (reply: ScriptInvocationReport) => void;

  constructor(readonly observers: ScriptWorkerObserver) { workers.push(this); }

  initialize(snapshot: ScriptTagSnapshot) {
    this.snapshots.push(snapshot);
    return Promise.resolve();
  }
  synchronize() { return Promise.resolve(); }
  load() { return Promise.resolve(); }
  invokeScript(invocation: ScriptInvocation): Promise<ScriptInvocationReport> {
    const origin: ScriptSliceOrigin = { ...invocation, id: this.origins.length + 1,
      kind: invocation.kindOfEntry ?? "invoke", source: "script" };
    this.origins.push(origin);
    this.observers.onBegin?.(origin);
    if (invocation.exportName === "OnKeyDown") {
      return new Promise((resolve) => { this.finishKeyDown = resolve; });
    }
    // Deliver replies in separate tasks like worker messages. Stop supplying
    // writes if the production guard fails so a regression cannot hang CI.
    const first = invocation.exportName === "OnLeft";
    if ((first || invocation.exportName === "OnRight") && this.origins.length <= 288) {
      const input = invocation.triggerData?.[0]?.value === true;
      const value = first ? input : !input;
      const ref = { scope: "", path: first ? "Right" : "Left" };
      return new Promise((resolve) => setTimeout(() => resolve({ ok: true, value: true, effects: { ...report().effects,
        writes: [{ ref, path: ref.path, value, previousValue: !value }] } }), 1));
    }
    return Promise.resolve(report(invocation.exportName === "OnUnloaded"));
  }
}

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
}, {
  id: "BoundLine", name: "BoundLine", objectType: "HmiLine", kind: "item", visible: true,
  properties: { X1: 0, Y1: 0, X2: 30, Y2: 0,
    Dynamics: { EndType: { ObjectType: "HmiTagDynamic", Tag: "Marker" } } },
  faceplateType: null, geometry: null, children: [],
}, ...scriptItems()]);
const other = screen("Other", "Screens", scriptItems());
const remoteDuplicate = screen("Duplicate", "Screens/Remote");
const screens = [demo, screen("Initial"), other, screen("Duplicate"), remoteDuplicate];
const languages = ["en-US", "de-DE"];
const demoOrigin = { instanceKey: rootScriptInstance, sourcePath: demo.sourcePath };
const enabledTag = { scope: "", path: "Enabled" };
const markerTag = { scope: "", path: "Marker" };
const tagTables: BundleTagTable[] = [{
  name: "Tags", path: "Tags.hmi.yml",
  tags: [
    { name: enabledTag.path, dataType: "Bool", startValue: "false", members: [] },
    { name: markerTag.path, dataType: "Int", startValue: "0", members: [] },
  ],
}];

function scriptItems(): ScreenNode[] {
  return [{
    id: "KeyHandler", name: "KeyHandler", objectType: "HmiTextItem", kind: "item", visible: true,
    properties: { EventHandlers: { KeyDown: {
      ObjectType: "HmiScriptEventHandler", Script: "VirtualEventModule.OnKeyDown",
    } } },
    faceplateType: null,
    geometry: { kind: "box", x: 0, y: 0, width: 20, height: 20, points: null }, children: [],
  }, {
    id: "BoundItem", name: "BoundItem", objectType: "HmiTextItem", kind: "item", visible: true,
    properties: { Dynamics: { Visible: { ObjectType: "HmiTagDynamic", Tag: "Enabled" } } },
    faceplateType: null,
    geometry: { kind: "box", x: 0, y: 22, width: 20, height: 20, points: null }, children: [],
  }];
}

function openPopup(overrides: Partial<Extract<ScriptUiEffect, { kind: "openPopup" }>> = {}): ScriptUiEffect {
  return {
    kind: "openPopup", screen: other.name, name: "Details", toggleOpen: false,
    caption: "Details", left: 0, top: 0, hideCloseButton: false, ...overrides,
  };
}

function lifecycleScreen(view: ScreenView): ScreenView {
  if (view !== demo && view !== other) return view;
  return { ...view, root: { ...view.root, properties: { EventHandlers: {
    Loaded: { ObjectType: "HmiScriptEventHandler", Script: "VirtualEventModule.OnLoaded" },
    Unloaded: { ObjectType: "HmiScriptEventHandler", Script: "VirtualEventModule.OnUnloaded" },
  } }, children: view.root.children.map((item) => item.id !== "KeyHandler" ? item : {
    ...item, properties: { ...item.properties, Dynamics: { Visible: {
      ObjectType: "HmiScriptDynamic", Property: "Visible", Script: "VirtualTriggerModule.Clock",
      Triggers: { Trigger_0: { TriggerType: "Cyclic", Cycle: "T100ms" } },
    } } },
  }) } };
}

function feedbackScreen(view: ScreenView): ScreenView {
  if (view !== demo) return view;
  return { ...view, root: { ...view.root, children: view.root.children.map((item) => {
    const tag = item.id === "KeyHandler" ? "Left" : item.id === "BoundItem" ? "Right" : undefined;
    if (!tag) return item;
    return { ...item, properties: { ...item.properties, Dynamics: { Visible: {
      ObjectType: "HmiScriptDynamic", Property: "Visible", Script: `VirtualTriggerModule.On${tag}`,
      Triggers: { Trigger_0: { Tag: tag } },
    } } } };
  }) } };
}

async function mountInspector(setup: "routing" | "lifecycle" | "feedback" = "routing", desktopProduced = false) {
  const lifecycle = setup === "lifecycle";
  const views = setup === "routing" ? screens : screens.map(lifecycle ? lifecycleScreen : feedbackScreen);
  const tables = setup !== "feedback" ? tagTables : [...tagTables, { name: "Peers", path: "Peers.hmi.yml",
    tags: ["Left", "Right"].map((name) => ({ name, dataType: "Bool", members: [] })) }];
  const triggerSource = lifecycle ? "export function Clock() { return true; }" : [
    'export function OnLeft() { Tags("Right").Write(Tags("Left").Read()); return true; }',
    'export function OnRight() { Tags("Left").Write(!Tags("Right").Read()); return true; }',
  ].join("\n");
  const sources = [demo, other].map(({ name }) => `source/Screens/${name}.screen.VirtualEventModule.hmi.js`);
  if (setup !== "routing") sources.push(...sources.map((path) => path.replace("VirtualEventModule", "VirtualTriggerModule")));
  const manifest: Bundle = {
    schemaVersion: "0.2", name: "Example", createdAt: "2026-01-01T00:00:00Z",
    source: { tiaVersion: "V21.1", project: null, hmiDevice: null, deviceType: null },
    languages: [], registry: null,
    contents: { screens: [], scenarios: [], sources, faceplates: [] },
  };
  const entries = new Map(sources.map((path) => [path, {
    path, read: () => Promise.resolve(path.includes("VirtualTriggerModule") ? triggerSource :
      'export function OnKeyDown() { HMIRuntime.UI.SysFct.ChangeScreenAsync("Other", ""); }' +
      (lifecycle ? '\nexport function OnLoaded() {}\nexport function OnUnloaded() { Tags("Enabled").Write(true); }' : "")),
  }]));
  const catalog = await readScriptCatalog(manifest, views, new Map(), entries);
  const model = { screens: views.map((view) => normalizeScreen(view, languages)), faceplates: new Map() };
  const store = new TagStore(tables, "en-US");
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
    flushSync(() => root.render(<ScreenInspector screens={views} model={model} live={live}
      scriptCatalog={catalog} tagTables={tables} desktopProduced={desktopProduced} />));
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
    scriptSession() {
      const session = routeHandlers.mock.contexts.at(-1);
      if (!(session instanceof ScriptSession)) throw new Error("ScreenInspector did not mount a script session.");
      return session;
    },
    instances: () => placements.mock.calls.at(-1)?.[0] ?? [],
    popups: () => [...mount.querySelectorAll<HTMLElement>("[data-script-popup]")],
  };
}

afterEach(() => {
  workers.length = 0;
  recordedScenes.clear();
  vi.restoreAllMocks();
});

function installScriptPolicy() {
  const dialog = HTMLDialogElement.prototype;
  const showModal = Object.getOwnPropertyDescriptor(dialog, "showModal");
  Object.defineProperty(dialog, "showModal", { configurable: true, value(this: HTMLDialogElement) { this.open = true; } });
  const policy = document.createElement("meta");
  policy.httpEquiv = "Content-Security-Policy";
  policy.content = scriptPolicy;
  document.head.append(policy);
  return () => {
    policy.remove();
    if (showModal) Object.defineProperty(dialog, "showModal", showModal);
    else Reflect.deleteProperty(dialog, "showModal");
  };
}

it.each(["web", "desktop"] as const)("shares an approved session through retirement, reset and disposal in %s mode", async (mode) => {
  vi.useFakeTimers({ now: 1_000, toFake: ["Date", "performance", "setTimeout", "clearTimeout"] });
  const restorePolicy = installScriptPolicy();
  const decisions = new Map<string, scriptTrust.ScriptTrustDecision>();
  vi.spyOn(scriptTrust, "hashScriptModules").mockResolvedValue("synthetic-inspector-hash");
  vi.spyOn(scriptTrust.pageScriptTrustStore, "read").mockImplementation((hash) => decisions.get(hash));
  vi.spyOn(scriptTrust.pageScriptTrustStore, "write").mockImplementation((hash, decision) => { decisions.set(hash, decision); });
  let dispose: (() => void) | undefined;
  try {
    const inspector = await mountInspector("lifecycle", mode === "desktop");
    dispose = inspector.dispose;
    const session = inspector.scriptSession();
    const reset = [...inspector.mount.querySelectorAll("button")].find((button) => button.textContent === "Reset to start values")!;
    const flush = () => vi.advanceTimersByTimeAsync(0);
    flushSync(() => reset.click());
    expect(workers).toHaveLength(0);
    await session.requestRun();
    if (mode === "web") {
      expect(session.getSnapshot().trust).toBe("prompt");
      expect(workers).toHaveLength(0);
      flushSync(() => session.answerTrust(true));
    }
    await flush();
    expect(decisions.get("synthetic-inspector-hash")).toBe("allow");
    expect(inspector.route([openPopup(), { kind: "changeScreen", screen: "Other", window: "Window" }])).toEqual([]);
    await flush();
    expect(inspector.scriptSession()).toBe(session);
    expect(inspector.instances().filter(({ sourcePath }) => sourcePath === other.sourcePath)).toHaveLength(2);
    expect(workers).toHaveLength(1);
    const first = workers[0]!;
    expect(first.snapshots).toHaveLength(1);
    const loaded = first.origins.filter(({ exportName }) => exportName === "OnLoaded");
    expect(loaded).toHaveLength(3);
    expect(new Set(loaded.map(({ contextId }) => contextId)).size).toBe(3);
    await vi.advanceTimersByTimeAsync(100);
    expect(first.origins.filter(({ exportName }) => exportName === "Clock")).toHaveLength(3);

    const retire = vi.spyOn(inspector.store, "retireInstanceNamespace");
    expect(inspector.route([{ kind: "closePopup", path: "/Details" }])).toEqual([]);
    await flush();
    expect(retire).toHaveBeenCalledOnce();
    expect(first.origins.filter(({ exportName }) => exportName === "OnUnloaded")).toHaveLength(1);
    expect(inspector.store.log.at(-1)).toMatchObject({ source: "script", scriptName: "OnUnloaded", newValue: true });

    flushSync(() => reset.click());
    await flush();
    expect(workers).toHaveLength(2);
    expect(first.terminate).toHaveBeenCalledOnce();
    const current = workers[1]!;
    expect(current.snapshots).toHaveLength(1);
    expect(current.snapshots[0]).toMatchObject({ startTime: 1_100,
      values: [{ ref: enabledTag, value: false, reset: true, timestamp: 1_100 }] });
    // Reset clears the scripted window choice. Initial has no handlers.
    expect(inspector.instances().map(({ sourcePath }) => sourcePath)).toEqual([
      demo.sourcePath, "Screens/Initial.screen.hmi.yml",
    ]);
    expect(current.origins.filter(({ exportName }) => exportName === "OnLoaded")).toHaveLength(1);
    expect(session.getSnapshot()).toMatchObject({ trust: "allowed", mode: "run", problems: [] });
    session.invokeEvent(rootScriptInstance, "KeyHandler", "KeyDown", [65, 0]);
    await flush();
    expect(current.finishKeyDown).toBeDefined();
    const timer: ScriptSliceOrigin = { ...current.origins[0]!, id: 100, kind: "timer", source: "timer" };
    current.observers.onBegin?.(timer);
    const revision = inspector.store.revision;
    const count = current.origins.length;
    expect(vi.getTimerCount()).toBeGreaterThan(0);
    dispose();
    dispose = undefined;
    current.finishKeyDown!(report(true));
    current.observers.onBackgroundReport?.(timer, report(true));
    await vi.advanceTimersByTimeAsync(1_000);
    expect(current.terminate).toHaveBeenCalledOnce();
    expect(current.origins).toHaveLength(count);
    expect(inspector.store.read(enabledTag)?.value).toBe(false);
    expect(inspector.store.revision).toBe(revision);
    expect(vi.getTimerCount()).toBe(0);
  } finally {
    dispose?.();
    restorePolicy();
    vi.useRealTimers();
  }
});

it.each(["web", "desktop"] as const)("shows why feedback stopped and recovers through the %s controls", async (mode) => {
  vi.useFakeTimers({ now: 1_000, toFake: ["Date", "performance", "setTimeout", "clearTimeout"] });
  const restorePolicy = installScriptPolicy();
  vi.spyOn(scriptTrust, "hashScriptModules").mockResolvedValue("approved-feedback-fixture");
  vi.spyOn(scriptTrust.pageScriptTrustStore, "read").mockReturnValue("allow");
  let dispose: (() => void) | undefined;
  try {
    const inspector = await mountInspector("feedback", mode === "desktop");
    dispose = inspector.dispose;
    const button = (text: string) => [...inspector.mount.querySelectorAll("button")].find((item) => item.textContent === text)!;
    const status = () => inspector.mount.querySelector('.screen-inspector__script-run [role="status"]');
    const click = async (text: string) => {
      flushSync(() => button(text).click());
      await vi.advanceTimersByTimeAsync(0);
    };
    await click("Run");
    expect(button("Run").getAttribute("aria-pressed")).toBe("true");
    const left = { scope: "", path: "Left" };
    flushSync(() => { inspector.store.write(left, true); });
    await vi.advanceTimersByTimeAsync(300);
    expect(workers[0]?.origins).toHaveLength(256);
    expect(workers[0]?.terminate).toHaveBeenCalledOnce();
    expect(button("Inspect").getAttribute("aria-pressed")).toBe("true");
    expect(status()?.textContent).toContain("Run stopped after 256 chained tag triggers");
    expect(status()?.textContent).toContain("reset the tag values, then choose Run");
    expect(button("Run").disabled).toBe(false);
    await click("Reset to start values");
    expect(inspector.store.read(left)?.value).toBe(false);
    expect(workers).toHaveLength(1);
    await click("Run");
    expect(workers).toHaveLength(2);
    expect(workers[1]?.snapshots).toHaveLength(1);
    expect(workers[1]?.snapshots[0]?.values).toContainEqual(expect.objectContaining({ ref: left, value: false, reset: true }));
    expect(workers[1]?.origins).toHaveLength(0);
    expect(button("Run").getAttribute("aria-pressed")).toBe("true");
    expect(status()).toBeNull();
    await click("Inspect");
    expect(button("Inspect").getAttribute("aria-pressed")).toBe("true");
    expect(status()).toBeNull();
  } finally {
    dispose?.();
    restorePolicy();
    vi.useRealTimers();
  }
}, 20_000);

describe("ScreenInspector script routing", () => {
  let inspector: Awaited<ReturnType<typeof mountInspector>>;

  beforeEach(async () => {
    inspector = await mountInspector();
  });

  afterEach(() => {
    inspector?.dispose();
  });

  function windowScreen() {
    const root = inspector.instances().find(({ key }) => key === rootScriptInstance);
    return root?.snapshotItems?.("Window")?.items.find(({ name }) => name === "Window")?.values.Screen;
  }

  it("retains an invalid bound marker's previous value across a preview rebuild", () => {
    const lineStyle = () => recordedScenes.get(demo.sourcePath)?.scene.byId.get("BoundLine")?.item.style.lineEnd;
    flushSync(() => { expect(inspector.store.write(markerTag, 3).ok).toBe(true); });
    flushSync(() => { expect(inspector.store.write(markerTag, 4).ok).toBe(true); });
    expect(lineStyle()).toBe("reversed-arrow");

    const preview = inspector.mount.querySelector<HTMLSelectElement>('select[aria-label="Preview"]');
    if (!preview) throw new Error("ScreenInspector did not render the Preview control.");
    flushSync(() => {
      preview.value = "at-rest";
      preview.dispatchEvent(new Event("change", { bubbles: true }));
    });
    expect(preview.value).toBe("at-rest");
    expect(lineStyle()).toBe("reversed-arrow");
    flushSync(() => { expect(inspector.store.write(markerTag, 6).ok).toBe(true); });
    expect(lineStyle()).toBe("circle");
  });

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

  it.each(["~", "~/", "//", "."])("changes the root via %s and keeps a popup open", (window) => {
    expect(inspector.route([openPopup({ screen: "Initial" })])).toEqual([]);
    const [popup] = inspector.popups();
    expect(inspector.route([{ kind: "changeScreen", screen: "Other", window }])).toEqual([]);
    expect(inspector.instances()).toContainEqual(expect.objectContaining({
      key: rootScriptInstance, sourcePath: other.sourcePath,
    }));
    expect(inspector.popups()).toEqual([popup]);
    expect(inspector.route([{ kind: "changeScreen", screen: "Demo", window }], {
      instanceKey: rootScriptInstance, sourcePath: other.sourcePath,
    })).toEqual([]);
    expect(windowScreen()).toBe("Initial");
    expect(inspector.popups()).toEqual([popup]);
  });

  it("routes tilde from an embedded screen to its top-level window", () => {
    const caller = inspector.instances().find(({ sourcePath }) => sourcePath === "Screens/Initial.screen.hmi.yml");
    if (!caller) throw new Error("ScreenInspector did not mount the embedded screen.");
    expect(inspector.route([{ kind: "changeScreen", screen: "Other", window: "~" }], {
      instanceKey: caller.key, sourcePath: caller.sourcePath,
    })).toEqual([]);
    expect(inspector.instances()).toContainEqual(expect.objectContaining({
      key: rootScriptInstance, sourcePath: other.sourcePath,
    }));
  });

  it.each(["~", "~/", "."])("changes the popup content via %s and preserves its shell", (window) => {
    expect(inspector.route([openPopup()])).toEqual([]);
    const [popup] = inspector.popups();
    const popupKey = popup?.dataset.scriptPopup;
    if (!popupKey) throw new Error("ScreenInspector did not open the caller's popup.");
    expect(inspector.route([{ kind: "changeScreen", screen: "Initial", window }], {
      instanceKey: popupKey, sourcePath: other.sourcePath,
    })).toEqual([]);
    expect(inspector.instances()).toContainEqual(expect.objectContaining({
      key: popupKey, sourcePath: "Screens/Initial.screen.hmi.yml",
    }));
    expect(inspector.instances()).toContainEqual(expect.objectContaining({
      key: rootScriptInstance, sourcePath: demo.sourcePath,
    }));
    expect(inspector.popups()).toEqual([popup]);
  });

  it("retires both previous popup scopes when a batch changes away and back", () => {
    expect(inspector.route([openPopup()])).toEqual([]);
    const [popup] = inspector.popups();
    const popupKey = popup?.dataset.scriptPopup;
    if (!popupKey) throw new Error("ScreenInspector did not open the caller's popup.");
    const originalScene = popup.querySelector("[data-render-screen]");
    expect(originalScene).not.toBeNull();
    const retire = vi.spyOn(inspector.store, "retireInstanceNamespace");
    expect(inspector.route([
      { kind: "changeScreen", screen: "Initial", window: "~" },
      { kind: "changeScreen", screen: "Other", window: "~" },
    ], { instanceKey: popupKey, sourcePath: other.sourcePath })).toEqual([]);
    const replacement = inspector.instances().find(({ key }) => key === popupKey);
    expect(replacement?.sourcePath).toBe(other.sourcePath);
    expect(replacement?.mountIdentity).toBeDefined();
    expect(replacement?.mountIdentity).not.toBe(popupKey);
    expect(retire).toHaveBeenCalledTimes(2);
    expect(retire).toHaveBeenCalledWith(popupKey);
    expect(retire).not.toHaveBeenCalledWith(replacement?.mountIdentity);
    expect(inspector.popups()).toEqual([popup]);
    expect(popup.querySelector("[data-render-screen]")).not.toBe(originalScene);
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

  it("keeps the Run interaction callbacks stable across tag updates", async () => {
    const restorePolicy = installScriptPolicy();
    try {
      expect(inspector.route([openPopup()])).toEqual([]);
      const session = inspector.scriptSession();
      await session.requestRun();
      if (session.getSnapshot().trust === "prompt") flushSync(() => session.answerTrust(true));
      await vi.waitFor(() => {
        expect(session.getSnapshot()).toMatchObject({ mode: "run", starting: false });
        expect(recordedScenes.get(demo.sourcePath)?.onScriptEvent).toBeTypeOf("function");
      });

      const sceneProps = (path: string) => {
        const props = recordedScenes.get(path);
        if (!props) throw new Error(`ScreenInspector did not render ${path}.`);
        return props;
      };
      const initialRoot = sceneProps(demo.sourcePath);
      const initialScenes = [initialRoot, sceneProps(other.sourcePath)];
      const callbacks = ["selectItem", "onScriptEvent", "isScriptFocusTarget", "renderScriptBadge"] as const;
      for (const props of initialScenes) {
        for (const callback of callbacks) {
          expect(props[callback], `${props.scene.screen.name} ${callback}`).toBeTypeOf("function");
        }
        const control = [...props.scene.byId.values()].find(({ item }) => item.id === "KeyHandler");
        expect(control && props.isScriptFocusTarget?.(control)).toBe(true);
      }
      const canvasBadges = '[data-render-screen] [data-script-badge="warning"]';
      expect(inspector.mount.querySelectorAll(canvasBadges)).toHaveLength(2);
      flushSync(() => { expect(inspector.store.write(enabledTag, true).ok).toBe(true); });

      for (const before of initialScenes) {
        const after = sceneProps(before.scene.screen.sourcePath);
        expect(after.scene).not.toBe(before.scene);
        for (const callback of callbacks) {
          expect.soft(after[callback], `${before.scene.screen.name} ${callback}`).toBe(before[callback]);
        }
      }
      expect(inspector.mount.querySelectorAll(canvasBadges)).toHaveLength(2);

      expect(inspector.route([{ kind: "changeScreen", screen: other.name, window: "Window" }])).toEqual([]);
      const mountedControl = sceneProps(demo.sourcePath).scene.byId.get("Window")?.embed?.nodes
        .find(({ item }) => item.id === "KeyHandler");
      const embedded = inspector.instances().find(({ sourcePath, key }) => sourcePath === other.sourcePath
        && !key.startsWith("popup:"));
      if (!mountedControl || !embedded) throw new Error("ScreenInspector did not mount the changed screen window.");
      const invoke = vi.spyOn(session, "invokeEvent").mockImplementation(() => {});
      initialRoot.onScriptEvent?.(mountedControl.id, { name: "KeyDown", args: [65, 0] });
      expect(invoke).toHaveBeenCalledWith(embedded.key, "KeyHandler", "KeyDown", [65, 0]);
    } finally {
      restorePolicy();
    }
  });
});
