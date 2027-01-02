// @vitest-environment jsdom

import { readFileSync } from "node:fs";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ScreenDocument } from "../src/components/ScreenDocument";
import { sceneSession } from "../src/components/sceneSession";
import { projectVciScreen } from "../src/editor/projection";
import type { ScreenNode, ScreenView } from "../src/generated/types";
import { createAtRestResolver, createLiveResolver } from "../src/render/bindings";
import { TagStore } from "../src/render/bindings/tagStore";
import { normalizeBundle, normalizeFaceplate, normalizeScreen } from "../src/render/normalize";
import type { RenderItem, RenderModel, RenderScreen } from "../src/render/normalize";
import { buildViewScene, ScreenScene, type ScreenSceneFocusRequest, type ScriptSceneEvent } from "../src/render/view";
import { embedTransform } from "../src/render/view/ScreenScene";
import { formatIoOutput, supportsIoFormat } from "../src/render/view/formatIo";
import { ellipticalPath } from "../src/render/view/shapes";
import { ScriptSession } from "../src/scripts/scriptSession";

function item(id: string, kind: RenderItem["kind"], values: Partial<RenderItem> = {}): RenderItem {
  return {
    id,
    name: id,
    sourcePath: "screen.screen.hmi.yml",
    objectType: kind,
    dialect: "screen",
    kind,
    layer: 0,
    order: 0,
    box: { x: 8, y: 12, width: 100, height: 40 },
    visible: true,
    style: {
      fill: "#fff",
      fillPattern: "solid",
      alternateFill: "#ddd",
      tertiaryFill: "#eee",
      stroke: "#000",
      strokeWidth: 1,
      dash: [],
      lineCap: "round",
      lineStart: "line",
      lineEnd: "line",
      opacity: 1,
      font: { family: "Arial", size: 12, bold: false, italic: false, strikethrough: false, underline: false },
      color: "#000",
      horizontalAlign: "left",
      verticalAlign: "top",
      padding: [1, 2, 1, 2],
      wrap: false,
      multiline: false,
      trim: "clip",
      radius: 0,
    },
    raw: {},
    effective: {},
    bindings: [],
    provenance: {},
    children: [],
    diagnostics: [],
    ...values,
  };
}

function screen(name: string, items: readonly RenderItem[], values: Partial<RenderScreen> = {}): RenderScreen {
  return {
    id: name,
    name,
    sourcePath: `${name}.screen.hmi.yml`,
    width: 400,
    height: 260,
    background: "#fafafa",
    languages: ["en-US", "pl-PL"],
    items,
    provenance: {},
    ...values,
  };
}

describe("preview visibility", () => {
  function sourceNode(id: string, values: Partial<ScreenNode> = {}): ScreenNode {
    return {
      id, name: id, objectType: "HmiRectangle", kind: "item", visible: true,
      faceplateType: null, properties: {}, geometry: null, children: [], ...values,
    };
  }

  it("shows editor objects while preserving at-rest layer, group, and binding rules", () => {
    const leaf = sourceNode("Bound", { properties: { Left: 15 } });
    const group = sourceNode("Group", {
      objectType: "HmiGroup", kind: "group", properties: { Visible: false }, children: [leaf],
    });
    const layer = sourceNode("Layer_0", {
      objectType: "HmiLayerPart", kind: "layer", visible: false, children: [group],
    });
    const empty = sourceNode("Layer_1", { objectType: "HmiLayerPart", kind: "layer" });
    const root = sourceNode("Screen", { kind: "screen", children: [layer, empty] });
    const normalized = normalizeScreen({
      name: root.name, sourcePath: "Screen.screen.hmi.yml", width: 400, height: 260, root, diagnostics: [],
    }, ["en-US"], undefined, undefined, ({ raw }) => ({
      overrides: raw.Left === 15 ? { Visible: false, Left: 25 } : {},
    }));
    const model = { screens: [normalized], faceplates: new Map() };
    const rest = buildViewScene(normalized, model, new Map());
    const editor = buildViewScene(normalized, model, new Map(), undefined, {
      mode: "editor", visibility: new Map(),
    });
    expect(rest.byId.get(leaf.id)?.visible).toBe(false);
    expect(editor.byId.get(leaf.id)).toMatchObject({ visible: true, item: { box: { x: 25 } } });
    expect(editor.layers.map(({ name }) => name)).toEqual(["Layer_0", "Layer_1"]);

    const layerId = editor.layers[0]!.id;
    expect(editor.byId.get(group.id)?.layerId).toBe(layerId);
    expect(editor.byId.get(leaf.id)?.layerId).toBe(layerId);
    const choices = new Map([[layerId, false], [group.id, true], [leaf.id, false]]);
    const build = () => buildViewScene(normalized, model, new Map(), undefined, { mode: "at-rest", visibility: choices });
    expect(build().visibility.get(group.id)).toEqual({ own: true, visible: false, hiddenByOverride: true });

    choices.set(layerId, true);
    const shown = build();
    expect(shown.byId.get(group.id)?.visible).toBe(true);
    expect(shown.visibility.get(leaf.id)).toEqual({ own: false, visible: false, hiddenByOverride: true });

    choices.delete(leaf.id);
    expect(build().visibility.get(leaf.id)).toEqual({ own: false, visible: false });
    choices.set(leaf.id, true);
    expect(build().byId.get(leaf.id)?.visible).toBe(true);

    choices.set(group.id, false);
    expect(build().visibility.get(leaf.id)).toEqual({ own: true, visible: false, hiddenByOverride: true });
    choices.set(group.id, true);
    expect(build().byId.get(leaf.id)?.visible).toBe(true);
  });

  it("keeps a nested layer behind its parent layer in both modes", () => {
    const leaf = sourceNode("Child", { visible: false });
    const nested = sourceNode("Layer_1", {
      objectType: "HmiLayerPart", kind: "layer", visible: false, children: [leaf],
    });
    const outer = sourceNode("Layer_0", {
      objectType: "HmiLayerPart", kind: "layer", visible: false, properties: { Visible: false }, children: [nested],
    });
    const root = sourceNode("Screen", { kind: "screen", children: [outer] });
    const normalized = normalizeScreen({
      name: root.name, sourcePath: "Screen.screen.hmi.yml", width: 400, height: 260, root, diagnostics: [],
    }, ["en-US"]);
    const model = { screens: [normalized], faceplates: new Map() };
    const rest = buildViewScene(normalized, model, new Map());
    const [parent, child] = rest.layers;
    expect(child?.parentLayerId).toBe(parent?.id);
    expect(rest.visibility.get(child!.id)).toEqual({ own: true, visible: false });
    expect(rest.byId.get(leaf.id)?.visible).toBe(false);

    const editor = buildViewScene(normalized, model, new Map(), undefined, {
      mode: "editor", visibility: new Map([[parent!.id, false], [child!.id, true]]),
    });
    expect(editor.visibility.get(child!.id)).toEqual({ own: true, visible: false, hiddenByOverride: true });
    expect(editor.byId.get(leaf.id)?.hiddenByOverride).toBe(true);

    const shown = buildViewScene(normalized, model, new Map(), undefined, {
      mode: "at-rest", visibility: new Map([[parent!.id, true]]),
    });
    expect(shown.byId.get(leaf.id)?.visible).toBe(true);
  });

  it("scopes layers to the embedding instance and gates them behind a manually hidden container", () => {
    const template = screen("Template", [item("child", "text", { layerId: "local-layer" })], {
      layers: [{ id: "local-layer", name: "Layer_0", visible: true }],
    });
    const root = screen("Host", ["first", "second"].map((id) =>
      item(id, "window", { window: { screenName: template.name } })));
    const model = { screens: [root, template], faceplates: new Map() };
    const initial = buildViewScene(root, model, new Map(), undefined, { mode: "editor", visibility: new Map() });
    const firstLayer = initial.layers.find(({ ownerId }) => ownerId === "first");
    const secondLayer = initial.layers.find(({ ownerId }) => ownerId === "second");
    expect(firstLayer?.id).toBeDefined();
    expect(secondLayer?.id).toBeDefined();
    expect(firstLayer?.id).not.toBe(secondLayer?.id);

    const overrides = new Map([[firstLayer!.id, false], [secondLayer!.id, true]]);
    const build = () => buildViewScene(root, model, new Map(), undefined, { mode: "editor", visibility: overrides });
    expect(build().visibility.get(secondLayer!.id)).toEqual({ own: true, visible: true });

    overrides.set("second", false);
    const next = build();
    expect(next.visibility.get(firstLayer!.id)).toEqual({ own: false, visible: false, hiddenByOverride: true });
    expect(next.visibility.get(secondLayer!.id)).toEqual({ own: true, visible: false, hiddenByOverride: true });
    expect(next.byId.get(JSON.stringify(["first", "child"])))
      .toMatchObject({ layerId: firstLayer!.id, visible: false, hiddenByOverride: true });
    expect(next.byId.get(JSON.stringify(["second", "child"])))
      .toMatchObject({ layerId: secondLayer!.id, visible: false, hiddenByOverride: true });
  });
});

describe("static screen view", () => {
  let host: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);
  });

  afterEach(() => {
    act(() => root.unmount());
    host.remove();
    vi.unstubAllGlobals();
  });

  it.each([
    { type: "HmiIOField", direction: "biDirectional", quality: false, alias: true },
    { type: "HmiIOField", direction: "toProperty", quality: true, alias: false },
    { type: "HmiSymbolicIOField", direction: "biDirectional", quality: true, alias: true },
  ])("keeps the compiled $direction $type readable without a reverse write", ({ type, direction, quality, alias }) => {
    const definitionPath = "faceplates/value/definition.json";
    const sourcePath = "source/Device/Screens/example.screen.hmi.yml";
    const main = screen("Example", [
      item("instance", "faceplate", {
        faceplate: { type: "Value", definitionPath, interface: alias ? { Input: { tag: "Sensor" } } : {} },
      }),
    ], { sourcePath });
    const definition = normalizeFaceplate({
      interface: [{ name: "Input", localTagName: "Value" }],
      localTags: [{ name: "Value", dataType: "Int", startValue: "27" }],
      screenItems: [{ elementId: 1, type, properties: { IOFieldType: "InputOutput" },
        dynamics: { ProcessValue: { dynamicType: "TagDynamic", tagDynamic: {
          tag: { name: "Value" }, isDirect: true, direction, affectsCurrentQuality: quality, twoWay: false,
        } } } }],
    }, "Value", definitionPath, ["en-US"]);
    const store = new TagStore([{ path: "source/Device/HMI Tags/Signals.yml", name: "Signals",
      tags: [{ name: "Sensor", dataType: "Int", startValue: "42", members: [] }] }]);
    const model = { screens: [main], faceplates: new Map([[definitionPath, definition]]) };
    const scene = buildViewScene(main, model, new Map(), undefined, undefined, { resolver: createLiveResolver(store) });
    const field = scene.nodes[0]!.embed!.nodes[0]!;
    expect(field.item.bindingResults?.ProcessValue).toMatchObject({
      status: "resolved", strategy: "direct", value: alias ? 42 : 27,
    });
    for (const run of [false, true]) {
      act(() => root.render(<ScreenScene scene={scene} language="en-US" selection={null}
        selectItem={vi.fn()} onWriteTag={(ref, value) => store.write(ref, value, "io-field")}
        onScriptEvent={run ? vi.fn() : undefined} />));
      expect(host.querySelector("input")).toBeNull();
      expect(store.log).toEqual([]);
    }
    const codes = scene.issues.filter(issue => issue.selectionId === field.id).map(issue => issue.code);
    if (direction === "biDirectional") expect(codes).toContain("read-only-binding");
    if (quality) expect(codes).toContain("unsupported-tag-quality");
  });

  it.each([
    { depth: 8, authorization: { $type: "ChromID", flags: 7, systemId: 3, objectId: 19, elementId: 2 }, blocked: true },
    { depth: 1, authorization: "None", blocked: false },
    { depth: 8, authorization: "None", blocked: false },
    { depth: 8, authorization: null, blocked: false },
    { depth: 9, authorization: null, blocked: true },
  ])("checks compiled part authorization at depth $depth ($authorization)", ({ depth, authorization, blocked }) => {
    let parts: unknown[] = [{ properties: { Authorization: authorization } }];
    for (let level = 1; level < depth; level++) {
      parts = [{ properties: { Authorization: null } }, { parts }];
    }
    const definition = normalizeFaceplate({
      faceplate: { properties: { Authorization: "None" }, parts },
      screenItems: [{ type: "HmiButton", properties: { Authorization: null }, parts }],
    }, "Parts", "faceplates/parts/definition.json", ["en-US"]);
    expect(Boolean(definition.authorizationRequired)).toBe(blocked);
    expect(Boolean(definition.items[0]?.authorizationRequired)).toBe(blocked);
  });

  it("checks compiled part authorization conservatively when the combined part count exceeds the reader limit", () => {
    const parts = Array.from({ length: 256 }, () => ({ parts: Array.from({ length: 256 }, () => ({})) }));
    const definition = normalizeFaceplate({ faceplate: { parts } }, "Parts", "faceplates/parts/definition.json", ["en-US"]);
    expect(definition.authorizationRequired).toBe(true);
  });

  it.each(["group", "root", "item"])("blocks protected compiled %s interactions without hiding the faceplate", (scope) => {
    const authorization = { $type: "ChromID", flags: 7, systemId: 3, objectId: 19, elementId: 2 };
    const properties = (target: string) => ({ Authorization: target === scope ? authorization : null });
    const definitionPath = "faceplates/test/definition.json";
    const main = screen("Example", [item("instance", "faceplate", {
      faceplate: { type: "Test", definitionPath, interface: {} },
    })]);
    const definition = normalizeFaceplate({
      faceplate: { properties: properties("root") },
      screenItems: [
        { elementId: 1, type: "HmiGroup", properties: { ...properties("group"), ContainedItems: { item: [2, 3] } } },
        { elementId: 2, type: "HmiToggleSwitch", properties: properties("item") },
        { elementId: 3, type: "HmiIOField", properties: { ...properties("item"), IOFieldType: "InputOutput" } },
        { elementId: 4, type: "HmiButton", properties: { Authorization: null } },
      ],
    }, "Test", definitionPath, ["en-US"], undefined, () => ({
      overrides: { ProcessValue: 20 },
      results: { ProcessValue: { status: "resolved", strategy: "direct", value: 20, message: "Tag",
        tag: { name: "Level", dataType: "Byte", source: "start", value: 20, ref: { scope: "local", path: "Level" } } } },
    }));
    const scene = buildViewScene(main, { screens: [main], faceplates: new Map([[definitionPath, definition]]) }, new Map());
    const write = vi.fn(() => ({ ok: true as const }));
    const dispatch = vi.fn();
    act(() => root.render(<ScreenScene scene={scene} language="en-US" selection={null}
      selectItem={vi.fn()} onWriteTag={write} onScriptEvent={dispatch} />));
    const control = host.querySelector<HTMLButtonElement>('[role="switch"]')!;
    expect(control.disabled).toBe(true);
    expect(host.querySelector("input")).toBeNull();
    act(() => {
      for (const type of ["pointerdown", "pointerup"]) {
        control.dispatchEvent(new PointerEvent(type, { bubbles: true, pointerId: 1, pointerType: "mouse" }));
      }
    });
    expect(dispatch).not.toHaveBeenCalled();
    expect(write).not.toHaveBeenCalled();
    expect(host.querySelector('[data-render-kind="button"]')?.getAttribute("data-render-script-enabled"))
      .toBe(String(scope !== "root"));
    expect(scene.issues.some(issue => issue.code === "unverified-authorization")).toBe(true);
  });

  it.each([false, true])("guards nested I/O and controls independently of script callbacks (Run=%s)", (run) => {
    const definitionPath = "faceplates/controls/definition.json";
    const main = screen("Example", [item("instance", "faceplate", {
      faceplate: { type: "Controls", definitionPath, interface: {} },
    })]);
    const names = ["Protected", "Disabled", "Active"];
    const definition = normalizeFaceplate({
      localTags: names.map(name => ({ name, dataType: "Int", startValue: "27" })),
      screenItems: names.flatMap((name, index) => {
        const id = 10 * (index + 1);
        return [
          { elementId: id, type: "HmiGroup", properties: {
            ContainedItems: { item: [id + 1] }, Enabled: name !== "Disabled",
            Authorization: name === "Protected" ? { $type: "ChromID", flags: 7, systemId: 3, objectId: 19, elementId: 2 } : null,
          } },
          { elementId: id + 1, type: "HmiGroup", properties: {
            ContainedItems: { item: [id + 2, id + 3] }, Enabled: true,
          } },
          { elementId: id + 2, type: "HmiIOField", properties: { Name: name, IOFieldType: "InputOutput" },
            dynamics: { ProcessValue: { dynamicType: "TagDynamic", tagDynamic: { tag: { name }, isDirect: true } } } },
          { elementId: id + 3, type: "HmiToggleSwitch", properties: { Name: name + " toggle" } },
        ];
      }),
    }, "Controls", definitionPath, ["en-US"]);
    const store = new TagStore([]);
    const scene = buildViewScene(main, { screens: [main], faceplates: new Map([[definitionPath, definition]]) },
      new Map(), undefined, undefined, { resolver: createLiveResolver(store) });
    const dispatch = vi.fn<(id: string, event: ScriptSceneEvent) => void>();
    act(() => root.render(<ScreenScene scene={scene} language="en-US" selection={null} selectItem={vi.fn()}
      onWriteTag={(ref, value) => ({ ...store.write(ref, value, "io-field"), changed: true })}
      onScriptEvent={run ? dispatch : undefined} />));
    const fields = host.querySelectorAll<HTMLElement>('[data-render-kind="io"]');
    const toggles = host.querySelectorAll<HTMLButtonElement>('[role="switch"]');
    expect(fields).toHaveLength(3);
    expect(toggles).toHaveLength(3);
    for (const [index, name] of names.entries()) {
      const field = fields[index]!;
      const toggle = toggles[index]!;
      const input = field.querySelector("input");
      const active = name === "Active";
      expect(Boolean(input && !input.disabled)).toBe(active);
      expect(toggle.disabled).toBe(!run || !active);
      act(() => {
        for (const target of [field, toggle]) {
          for (const type of ["pointerdown", "pointerup"]) {
            target.dispatchEvent(new PointerEvent(type, { bubbles: true, pointerId: 1, pointerType: "mouse" }));
          }
        }
        toggle.click();
        if (input) {
          Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(input, "42");
          input.dispatchEvent(new Event("input", { bubbles: true }));
          input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
        }
      });
      if (!active) {
        expect(dispatch).not.toHaveBeenCalled();
        expect(store.log).toEqual([]);
      }
    }
    expect(store.log).toMatchObject([{ ref: { path: "Active" }, newValue: 42, source: "io-field" }]);
    const events = dispatch.mock.calls.map(([, event]) => event.name);
    expect(events.filter(name => name === "StateChanged")).toHaveLength(run ? 1 : 0);
    expect(events.filter(name => name === "InputFinished")).toHaveLength(run ? 1 : 0);
  });

  it.each([false, true])("commits a scientific edit once, dispatching its stored value only in Run (Run=%s)", (run) => {
    const tables = [{ path: "Demo.hmi.yml", name: "Demo",
      tags: [{ name: "Level", dataType: "Real", startValue: "1230", members: [] }] }];
    const store = new TagStore(tables, "de-DE");
    const live = createLiveResolver(store);
    const source: ScreenView = {
      name: "Example", sourcePath: "Example.screen.hmi.yml", width: 400, height: 260, diagnostics: [],
      root: {
        id: "root", name: "Example", kind: "screen", objectType: "HmiScreen", visible: true,
        properties: {}, geometry: null, faceplateType: null, children: [{
          id: "setpoint", name: "Setpoint", kind: "item", objectType: "HmiIOField", visible: true,
          geometry: { kind: "box", x: 8, y: 12, width: 120, height: 40, points: null },
          faceplateType: null, children: [], properties: {
            IOFieldType: "InputOutput", OutputFormat: "{E2}",
            Dynamics: { ProcessValue: { ObjectType: "HmiTagDynamic", Tag: "Level" } },
          },
        }],
      },
    };
    const main = normalizeScreen(source, ["de-DE"]);
    const model = { screens: [main], faceplates: new Map() };
    const session = sceneSession(main, model, new Map(), new Map([[source.sourcePath, "root"]]), undefined, live);
    const catalog = {
      screens: new Map(), faceplates: new Map(), modules: new Map(), globals: new Map(), diagnostics: [], roleNames: [],
      apiInventory: { scripts: [], totals: [], willStopBySource: new Map() },
    };
    const scripts = new ScriptSession({ catalog, store, tables });
    const invoke = vi.spyOn(scripts, "invokeEvent");
    const write = vi.spyOn(store, "write");
    act(() => root.render(<ScreenDocument screen={source} session={session} model={model}
      faceplates={new Map()} entries={new Map()} sourceIssues={[]} scriptCatalog={catalog}
      scriptSession={scripts} scriptRunning={run} scriptPausing={false} scriptProblems={[]}
      stoppedProblemIds={new Set()} scriptTrace={undefined} navigateToScript={vi.fn()} live={live}
      tagTables={tables} popups={[]} onClosePopup={vi.fn()} scriptFocus={undefined} loginRequest={undefined}
      onDismissLogin={vi.fn()} previewMode="editor" setPreviewMode={vi.fn()} paused={false}
      setPaused={vi.fn()} scenarios={[]} schemaVersion="0.5" catalogueSource={null} navigate={vi.fn()} />));
    const input = host.querySelector<HTMLInputElement>('.render-io-input input')!;
    const finish = (value: string) => {
      act(() => input.focus());
      act(() => {
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
        input.dispatchEvent(new Event("input", { bubbles: true }));
        input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
      });
      act(() => input.blur());
    };
    const finished = () => invoke.mock.calls.filter(([, , event]) => event === "InputFinished");
    expect(input.value).toBe("1,23E+3");
    finish("1,24E+3");
    expect(write).toHaveBeenCalledTimes(1);
    expect(store.log).toMatchObject([{ ref: { path: "Level" }, newValue: 1240, source: "io-field" }]);
    expect(finished()).toEqual(run ? [["root", "setpoint", "InputFinished", [1240]]] : []);
    finish("1,24E+3");
    expect(write).toHaveBeenCalledTimes(1);
    finish("1,240E+3");
    expect(input.value).toBe("1,24E+3");
    write.mockClear();
    finish("1,24E++3");
    expect(input.getAttribute("aria-invalid")).toBe("true");
    expect(store.read(store.log[0]!.ref)?.value).toBe(1240);
    expect(write).not.toHaveBeenCalled();
    expect(finished()).toHaveLength(run ? 1 : 0);
  });

  it.each(["HmiIOField", "HmiSymbolicIOField"])("renders an input when the mode of %s is omitted", (type) => {
    const ref = { scope: "device", path: "Level" };
    const model = normalizeFaceplate(
      { screenItems: [{ type }] },
      "Example", "definition.json", ["en-US"], undefined,
      () => ({
        overrides: { ProcessValue: 80 },
        diagnostics: [],
        results: {
          ProcessValue: {
            status: "resolved", strategy: "direct", value: 80, message: "Tag",
            tag: { name: "Level", dataType: "Byte", source: "start", value: 80, ref },
          },
        },
      }),
    );
    expect(model.items[0]?.raw).toEqual({});
    const scene = buildViewScene(model, { screens: [model], faceplates: new Map() }, new Map());
    act(() => root.render(<ScreenScene scene={scene} language="en-US" selection={null}
      selectItem={() => {}} onWriteTag={() => ({ ok: true })} />));
    expect(host.querySelector<HTMLInputElement>("input")?.value).toBe("80");
  });

  it.each([
    { kind: "io", display: "0101 0000", run: false },
    { kind: "symbolic-io", display: "Ready", run: true },
  ] as const)("writes a direct $kind process value and obeys the dynamized field mode", ({ kind, display, run }) => {
    const ref = { scope: "device", path: "Level" };
    const renderMode = (mode: number) => {
      const field = item("Setpoint", kind, {
        raw: { IOFieldType: "InputOutput" },
        field: { value: 80, format: "{B8,4}", unit: {} },
        ...(kind === "symbolic-io" && { text: { "en-US": "Ready" } }),
        bindingResults: {
          ProcessValue: {
            status: "resolved", strategy: "direct", value: 80, message: "Tag",
            tag: { name: "Level", dataType: "Byte", source: "start", value: 80, ref },
          },
          IOFieldType: { status: "resolved", strategy: "direct", value: mode, message: "Tag" },
          ...(kind === "symbolic-io" && { Text: { status: "resolved", value: "Ready", message: "Text list value" } }),
        },
      });
      const main = screen("Example", [field]);
      return buildViewScene(main, { screens: [main], faceplates: new Map() }, new Map());
    };
    const write = vi.fn<(target: typeof ref, value: string) =>
      { ok: true; changed: boolean } | { ok: false; error: string }>((_, value) => value === "5"
      ? { ok: false, error: "Write refused" } : { ok: true, changed: value !== "80" });
    const onScriptEvent = vi.fn<(id: string, event: ScriptSceneEvent) => void>();
    const selectItem = vi.fn<(id: string) => void>();
    const paint = (scene: ReturnType<typeof renderMode>) => {
      act(() => root.render(<ScreenScene scene={scene} language="en-US" selection={null}
        selectItem={selectItem} onWriteTag={write} onScriptEvent={run ? onScriptEvent : undefined} />));
    };

    paint(renderMode(0));
    expect(host.querySelector("input")).toBeNull();
    expect(host.textContent).toContain(display);
    paint(renderMode(2));
    const input = host.querySelector("input")!;
    expect(input.value).toBe(display);
    const type = (value: string) => act(() => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(input, value);
      input.dispatchEvent(new Event("input", { bubbles: true }));
      input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    });
    act(() => input.focus());
    expect(input.value).toBe("0101 0000");
    type("0b0102");
    expect(write).not.toHaveBeenCalled();
    expect(host.querySelector('[role="alert"]')?.textContent).toContain("binary");
    type("0b0101");
    expect(host.querySelector('[role="alert"]')?.textContent).toContain("Write refused");
    type("0b01010000");
    expect(onScriptEvent.mock.calls.filter(([, event]) => event.name === "InputFinished")).toEqual([]);
    write.mockClear();
    type("0b1111");
    expect(write).toHaveBeenCalledExactlyOnceWith(ref, "15");
    expect(onScriptEvent.mock.calls.filter(([, event]) => event.name === "InputFinished"))
      .toEqual(run ? [["Setpoint", { name: "InputFinished", ref }]] : []);
    if (run) {
      expect(write.mock.invocationCallOrder[0]).toBeLessThan(onScriptEvent.mock.invocationCallOrder.at(-1)!);
      expect(onScriptEvent.mock.calls.filter(([, event]) => event.name !== "InputFinished" && event.name !== "KeyDown"))
        .toEqual([]);
    }
  });

  it("restores labels and fonts for text and toggle controls when switching languages", () => {
    const font = item("label", "text").style.font;
    const translations = {
      text: { "en-US": "Ready", "de-AT": "Bereit", "de-DE": "Fertig", "pl-PL": "" },
      fonts: {
        "en-US": { ...font, size: 14 }, "de-AT": { ...font, size: 16 }, "de-DE": { ...font, size: 20 },
      },
    };
    Object.setPrototypeOf(translations.text, { "fr-CA": "Inherited" });
    Object.setPrototypeOf(translations.fonts, { "fr-CA": { ...font, size: 99 } });
    const main = screen("Example", [
      item("label", "text", translations),
      item("switch", "control", { ...translations, objectType: "HmiToggleSwitch" }),
    ]);
    const scene = buildViewScene(main, { screens: [main], faceplates: new Map() }, new Map());
    const paint = (language: string, label: string, size: number) => {
      act(() => root.render(<ScreenScene scene={scene} language={language} selection={null} selectItem={vi.fn()} />));
      for (const selector of [".render-text", '[role="switch"]']) {
        const element = host.querySelector<HTMLElement>(selector)!;
        expect(element.textContent, selector).toBe(label);
        expect(element.style.fontSize, selector).toBe(`${size}px`);
      }
    };
    paint("de-DE", "Fertig", 20);
    paint("DE-de", "Bereit", 16);
    paint("pl-PL", "", 14);
    paint("fr-CA", "Ready", 14);
    paint("de-DE", "Fertig", 20);
  });

  it("uses local geometry, switches language, and selects the original item ID", () => {
    const shape = item("border", "rectangle", { transform: { angle: 30, pivotX: 3, pivotY: 10 } });
    const caption = item("title", "text", {
      text: { "en-US": "Pressure", "pl-PL": "Ciśnienie" },
      provenance: { Font: "fallback" },
    });
    const main = screen("Example", [shape, caption]);
    const scene = buildViewScene(main, { screens: [main], faceplates: new Map() }, new Map());
    const selectItem = vi.fn<(id: string) => void>();
    act(() => root.render(<ScreenScene scene={scene} language="en-US" selection={null} selectItem={selectItem} />));

    const surface = host.querySelector<HTMLElement>("[data-render-screen]");
    const rectangle = host.querySelector<HTMLElement>('[data-render-item="border"]');
    const outline = rectangle?.querySelector("rect");
    expect(surface?.style.width).toBe("400px");
    expect(rectangle?.style.left).toBe("8px");
    expect(rectangle?.style.transformOrigin).toBe("3px 10px");
    expect(outline?.getAttribute("width")).toBe("99");
    expect(host.textContent).toContain("Pressure");
    const title = host.querySelector<HTMLElement>('[data-render-item="title"]');
    act(() => title?.click());
    expect(selectItem).toHaveBeenCalledWith("title");

    act(() => root.render(
      <ScreenScene scene={scene} language="pl-PL" selection="title" selectItem={selectItem} highlightFallbacks />,
    ));
    expect(host.textContent).toContain("Ciśnienie");
    expect(rectangle?.querySelector("rect")).toBe(outline);
    expect(title?.dataset.renderSelected).toBe("true");
    expect(title?.classList.contains("render-item--fallback")).toBe(true);
  });

  it("draws the configured cap on plain lines and uses butt when either end has a marker", () => {
    const definition = normalizeFaceplate({ screenItems: [
      {}, { CapType: 256 }, { CapType: 512 }, { CapType: 256, StartType: 2 }, { EndType: 2 },
    ].map((properties, index) => ({
      elementId: index + 1, type: "HmiLine",
      properties: { X1: 0, Y1: index * 6, X2: 30, Y2: index * 6, ...properties },
    })) }, "Example", "definition.json", ["en-US"]);
    const main = screen("Example", [...definition.items, item("border", "rectangle")]);
    const scene = buildViewScene(main, { screens: [main], faceplates: new Map() }, new Map());
    act(() => root.render(<ScreenScene scene={scene} language="en-US" selection={null} selectItem={vi.fn()} />));

    const caps = Array.from(host.querySelectorAll("svg line"), (line) => line.getAttribute("stroke-linecap"));
    expect(caps).toEqual(["round", "square", "butt", "butt", "butt"]);
    expect(host.querySelector("svg rect")?.getAttribute("stroke-linecap")).toBeNull();
  });

  it("draws a rotated arrow with the full dashed shaft under a solid head", () => {
    const arrow = item("arrow", "line", {
      box: { x: 8, y: 12, width: 26, height: 0 },
      transform: { angle: -45, pivotX: 13, pivotY: 0 },
    });
    const render = (stroke: string, strokeWidth: number) => {
      const style = { ...arrow.style, stroke, strokeWidth, dash: [6, 3], lineEnd: "arrow" as const };
      const main = screen("Example", [{ ...arrow, style }]);
      const model = { screens: [main], faceplates: new Map() };
      const scene = buildViewScene(main, model, new Map());
      act(() => root.render(<ScreenScene scene={scene} language="en-US" selection={null} selectItem={vi.fn()} />));
    };
    render("#13ab42", 3);

    const shape = host.querySelector<HTMLElement>('[data-render-item="arrow"]');
    const shaft = shape?.querySelector("line");
    const head = shape?.querySelector("path");
    expect(shape?.style.transform).toBe("rotate(-45deg)");
    expect(shaft?.getAttribute("x2")).toBe("26");
    expect(shaft?.getAttribute("stroke-dasharray")).toBe("6 3");
    expect(shape?.querySelectorAll("path")).toHaveLength(1);
    expect(head?.getAttribute("d")).toBe("M 30.5 0 L 21.5 4.5 L 21.5 -4.5 Z");
    expect(head?.getAttribute("fill")).toBe("#13ab42");
    expect(head?.hasAttribute("stroke-dasharray")).toBe(false);

    render("#13ab42", 0);
    expect(shape?.querySelector("path")).toBeNull();
    render("#aa2147", 3);
    expect(shape?.querySelector("path")?.getAttribute("fill")).toBe("#aa2147");
  });

  it("paints the alternate dash before the main shaft and keeps the arrowhead solid", () => {
    const definition = normalizeFaceplate({ screenItems: [{
      elementId: 1, type: "HmiLine", properties: {
        X1: 0, Y1: 0, X2: 26, Y2: 0, EndType: 2, DashType: 4, LineWidth: 3, LineColor: "Blue",
        AlternateLineColor: 0x80ff0000,
      },
    }] }, "Example", "definition.json", ["en-US"]);
    const main = screen("Example", definition.items);
    const scene = buildViewScene(main, { screens: [main], faceplates: new Map() }, new Map());
    act(() => root.render(<ScreenScene scene={scene} language="en-US" selection={null} selectItem={vi.fn()} />));

    const lines = [...host.querySelectorAll("svg line")];
    expect(lines.map((line) => [line.getAttribute("stroke"), line.getAttribute("stroke-dasharray"),
      line.getAttribute("stroke-linecap")])).toEqual([
      ["#ff000080", "0 3 3 3 3 3 9 0", "butt"], ["#0000ff", "9 3 3 3 3 3", "butt"],
    ]);
    const marker = host.querySelector("svg path");
    expect(marker?.getAttribute("fill")).toBe("#0000ff");
    expect(marker?.hasAttribute("stroke-dasharray")).toBe(false);
  });

  it("preserves the full path of a decorated polyline and a signed elliptical arc", () => {
    const points = [{ x: 0, y: 0 }, { x: 0, y: 0 }, { x: 0, y: 10 }, { x: 20, y: 10 }, { x: 20, y: 10 }];
    const polyline = item("polyline", "polyline", { points });
    const arc = item("arc", "elliptical-arc", {
      box: { x: 0, y: 0, width: 80, height: 40 }, arc: { startAngle: 0, angleRange: -90 },
    });
    const main = screen("Example", [polyline, arc].map((line) => ({
      ...line, style: { ...line.style, strokeWidth: 3, lineStart: "arrow", lineEnd: "arrow" },
    })));
    const scene = buildViewScene(main, { screens: [main], faceplates: new Map() }, new Map());
    act(() => root.render(<ScreenScene scene={scene} language="en-US" selection={null} selectItem={vi.fn()} />));

    expect(host.querySelector("svg polyline")?.getAttribute("points")).toBe("0,0 0,0 0,10 20,10 20,10");
    expect(host.querySelector('[data-render-item="arc"] svg path[fill="none"]')?.getAttribute("d"))
      .toBe(ellipticalPath(80, 40, 0, -90, false));
  });

  it.each([
    { reason: "a drag", blur: false, releaseArgs: [80, 80, 2, 16] },
    { reason: "window blur", blur: true, releaseArgs: [40, 60, 1, 16] },
  ])("pairs a Run-mode release with the initially pressed item after $reason", ({ blur, releaseArgs }) => {
    const main = screen("Example", [item("first", "button"), item("second", "button")]);
    const scene = buildViewScene(main, { screens: [main], faceplates: new Map() }, new Map());
    const selectItem = vi.fn<(id: string) => void>();
    const onScriptEvent = vi.fn();
    act(() => root.render(<ScreenScene scene={scene} language="en-US" selection={null}
      selectItem={selectItem} onScriptEvent={onScriptEvent} />));

    const surface = host.querySelector<HTMLElement>("[data-render-screen]")!;
    const first = host.querySelector<HTMLElement>('[data-render-item="first"]')!;
    const second = host.querySelector<HTMLElement>('[data-render-item="second"]')!;
    vi.spyOn(surface, "getBoundingClientRect").mockReturnValue(new DOMRect(10, 20, 200, 130));
    act(() => {
      first.dispatchEvent(new PointerEvent("pointerdown", {
        bubbles: true, pointerId: 1, pointerType: "mouse", clientX: 30, clientY: 50, ctrlKey: true,
      }));
      second.click();
      if (blur) window.dispatchEvent(new FocusEvent("blur"));
      second.dispatchEvent(new PointerEvent("pointerup", {
        bubbles: true, pointerId: 1, pointerType: "mouse", clientX: 50, clientY: 60, shiftKey: true,
      }));
    });

    expect(onScriptEvent.mock.calls).toEqual([
      ["first", { name: "Down", args: [40, 60, 1, 16] }],
      ["first", { name: "Up", args: releaseArgs }],
    ]);
    expect(selectItem).not.toHaveBeenCalled();
  });

  it("routes group children individually, respecting focus, supported events, pointer cancellation and screen teardown", () => {
    const main = screen("Example", [
      item("box", "rectangle", { objectType: "HmiRectangle" }),
      item("group", "group", { objectType: "HmiGroup", children: [
        item("label", "text", { objectType: "HmiTextItem" }),
      ] }),
      item("blocked", "group", { objectType: "HmiGroup", effective: { Enabled: false }, children: [
        item("blockedChild", "text", { objectType: "HmiTextItem" }),
      ] }),
      item("disabled", "rectangle", { objectType: "HmiRectangle", effective: { Enabled: false } }),
    ]);
    const scene = buildViewScene(main, { screens: [main], faceplates: new Map() }, new Map());
    const onScriptEvent = vi.fn();
    act(() => root.render(<ScreenScene scene={scene} language="en-US" selection={null}
      selectItem={vi.fn()} onScriptEvent={onScriptEvent} isScriptFocusTarget={() => true} />));
    const get = (id: string) => host.querySelector<HTMLElement>(`[data-render-item="${id}"]`)!;
    const press = (id: string, type: string, button = 0) => get(id).dispatchEvent(
      new PointerEvent(type, { bubbles: true, pointerId: 1, pointerType: "mouse", clientX: 25, clientY: 30, button }),
    );
    expect(get("group").hasAttribute("tabindex")).toBe(false);
    expect(get("label").tabIndex).toBe(0);
    act(() => {
      for (const id of ["group", "disabled", "blockedChild"]) {
        get(id).focus();
        press(id, "pointerdown");
        press(id, "pointerup");
      }
      get("box").focus();
      press("box", "pointerdown");
      press("box", "pointerup");
      press("box", "pointerdown", 2);
      press("box", "pointerup", 2);
      press("box", "contextmenu", 2);
      press("box", "pointerdown");
      press("box", "pointercancel");
      get("label").focus();
      get("label").dispatchEvent(new KeyboardEvent("keydown", { key: "A", keyCode: 65, bubbles: true }));
      get("label").dispatchEvent(new KeyboardEvent("keyup", { key: "A", keyCode: 65, bubbles: true }));
      press("label", "pointerdown");
      press("label", "pointerup");
    });
    act(() => root.render(null));
    expect(onScriptEvent.mock.calls).toEqual([
      ["box", { name: "Activated", args: [] }],
      ["box", { name: "Tapped", args: [25, 30, 0, 16] }],
      ["box", { name: "ContextTapped", args: [25, 30, 0, 18] }],
      ["box", { name: "Deactivated", args: [] }],
      ["label", { name: "Activated", args: [] }],
      ["label", { name: "KeyDown", args: [65, 0] }],
      ["label", { name: "KeyUp", args: [65, 0] }],
      ["label", { name: "Tapped", args: [25, 30, 0, 16] }],
    ]);
  });

  describe("Tab in Run mode", () => {
    function renderTargets(withTabSequence = false) {
      const main = screen("Example", [
        item("shape", "rectangle", { objectType: "HmiRectangle" }),
        ...(withTabSequence ? [item("ordered", "rectangle", { objectType: "HmiRectangle", raw: { TabIndex: 2 } })] : []),
        item("switch", "control", { objectType: "HmiToggleSwitch" }),
      ]);
      const scene = buildViewScene(main, { screens: [main], faceplates: new Map() }, new Map());
      const dispatch = vi.fn<(id: string, event: ScriptSceneEvent) => void>();
      act(() => root.render(<ScreenScene scene={scene} language="en-US" selection={null}
        selectItem={vi.fn()} onScriptEvent={dispatch} isScriptFocusTarget={() => true} />));
      const shape = host.querySelector<HTMLElement>('[data-render-item="shape"]')!;
      return { shape, dispatch };
    }

    function pointerFocus(target: HTMLElement) {
      const pointer = { bubbles: true, pointerId: 1, pointerType: "mouse", isPrimary: true };
      act(() => {
        target.dispatchEvent(new PointerEvent("pointerdown", pointer));
        target.focus();
        target.dispatchEvent(new PointerEvent("pointerup", pointer));
      });
      expect(document.activeElement).toBe(target);
    }

    // jsdom does not move focus on Tab. Check whether the browser can perform its default navigation.
    function pressKey(key: "Tab" | "Escape", shiftKey = false) {
      const init = { key, keyCode: key === "Tab" ? 9 : 27, shiftKey, bubbles: true, cancelable: true };
      const down = new KeyboardEvent("keydown", init);
      act(() => {
        document.activeElement!.dispatchEvent(down);
        document.activeElement!.dispatchEvent(new KeyboardEvent("keyup", init));
      });
      return down;
    }

    it("keeps a pointer-focused shape active on Tab without forwarding either key event", () => {
      const { shape, dispatch } = renderTargets();
      pointerFocus(shape);
      dispatch.mockClear();
      expect(pressKey("Tab").defaultPrevented).toBe(true);
      expect(document.activeElement).toBe(shape);
      expect(pressKey("Tab", true).defaultPrevented).toBe(false);
      expect(dispatch).not.toHaveBeenCalled();
    });

    it("leaves keyboard entry and re-entry after Escape or blur free to tab forward", () => {
      const { shape } = renderTargets();
      function enterByPointer() {
        pointerFocus(shape);
        expect(pressKey("Tab").defaultPrevented).toBe(true);
      }
      expect(shape.tabIndex).toBe(0);
      act(() => shape.focus());
      expect(pressKey("Tab").defaultPrevented).toBe(false);
      enterByPointer();
      pressKey("Escape");
      expect(document.activeElement).toBe(shape);
      expect(pressKey("Tab").defaultPrevented).toBe(false);
      enterByPointer();
      act(() => { shape.blur(); shape.focus(); });
      expect(pressKey("Tab").defaultPrevented).toBe(false);
      enterByPointer();
      act(() => { window.dispatchEvent(new FocusEvent("blur")); });
      expect(pressKey("Tab").defaultPrevented).toBe(false);
    });

    it("preserves native control navigation after a click", () => {
      renderTargets();
      // The control's padding can take focus before the nested switch does.
      pointerFocus(host.querySelector<HTMLElement>('[data-render-item="switch"]')!);
      expect(pressKey("Tab").defaultPrevented).toBe(false);
      pointerFocus(host.querySelector<HTMLElement>('[role="switch"]')!);
      expect(pressKey("Tab").defaultPrevented).toBe(false);
    });

    it("allows Tab from both the object with a positive TabIndex and its unnumbered sibling", () => {
      const { shape } = renderTargets(true);
      pointerFocus(shape);
      expect(pressKey("Tab").defaultPrevented).toBe(false);
      pointerFocus(host.querySelector<HTMLElement>('[data-render-item="ordered"]')!);
      expect(pressKey("Tab").defaultPrevented).toBe(false);
    });
  });

  it("activates a focus-only screen window on a focus request without synthesizing pointer or key events", () => {
    const main = screen("Example", [item("window", "window", { objectType: "HmiScreenWindow" })]);
    const scene = buildViewScene(main, { screens: [main], faceplates: new Map() }, new Map());
    const onScriptEvent = vi.fn();
    act(() => root.render(<ScreenScene scene={scene} language="en-US" selection={null}
      selectItem={vi.fn()} onScriptEvent={onScriptEvent} focusRequest={{ nodeId: "window" }} />));
    const target = host.querySelector<HTMLElement>('[data-render-item="window"]')!;
    expect(document.activeElement).toBe(target);
    act(() => {
      for (const type of ["pointerdown", "pointerup", "contextmenu"]) {
        target.dispatchEvent(new PointerEvent(type, { bubbles: true, pointerId: 1, pointerType: "mouse" }));
      }
      for (const type of ["keydown", "keyup"]) {
        target.dispatchEvent(new KeyboardEvent(type, { bubbles: true, key: "Enter" }));
      }
      target.blur();
    });
    expect(onScriptEvent.mock.calls).toEqual([
      ["window", { name: "Activated", args: [] }],
      ["window", { name: "Deactivated", args: [] }],
    ]);
  });

  it("does not replay a local StateChanged after disabling and re-enabling a switch", () => {
    const dispatch = vi.fn<(id: string, event: ScriptSceneEvent) => void>();
    const paint = (enabled: boolean) => {
      const main = screen("Example", [
        item("switch", "control", { objectType: "HmiToggleSwitch", effective: { Enabled: enabled } }),
      ]);
      const scene = buildViewScene(main, { screens: [main], faceplates: new Map() }, new Map());
      act(() => root.render(<ScreenScene scene={scene} language="en-US" selection={null}
        selectItem={vi.fn()} onScriptEvent={dispatch} />));
      const toggle = host.querySelector<HTMLButtonElement>('[role="switch"]')!;
      expect(toggle.disabled).toBe(!enabled);
      return toggle;
    };
    const toggle = paint(true);
    act(() => toggle.click());
    expect(toggle.getAttribute("aria-checked")).toBe("true");
    paint(false);
    paint(true);
    expect(dispatch.mock.calls.filter(([, event]) => event.name === "StateChanged"))
      .toEqual([["switch", { name: "StateChanged", args: [true] }]]);
  });

  it("keeps a single logical focus across native controls and dispatches a toggle change once", () => {
    const main = screen("Example", [
      item("options", "control", { objectType: "HmiCheckBoxGroup", effective: { SelectionItems: {
        A: { ObjectType: "HmiSelectionItemPart" }, B: { ObjectType: "HmiSelectionItemPart" },
      } } }),
      item("switch", "control", { objectType: "HmiToggleSwitch" }),
    ]);
    const scene = buildViewScene(main, { screens: [main], faceplates: new Map() }, new Map());
    const onScriptEvent = vi.fn();
    act(() => root.render(<ScreenScene scene={scene} language="en-US" selection={null}
      selectItem={vi.fn()} onScriptEvent={onScriptEvent} isScriptFocusTarget={() => true} />));
    const options = host.querySelectorAll<HTMLButtonElement>('[role="checkbox"]');
    const toggle = host.querySelector<HTMLButtonElement>('[role="switch"]')!;
    expect(toggle.closest<HTMLElement>("[data-render-item]")!.tabIndex).toBe(-1);
    act(() => {
      options[0]!.focus();
      options[1]!.focus();
      toggle.focus();
      toggle.click();
    });
    expect(onScriptEvent.mock.calls).toEqual([
      ["options", { name: "Activated", args: [] }],
      ["options", { name: "Deactivated", args: [] }],
      ["switch", { name: "Activated", args: [] }],
      ["switch", { name: "StateChanged", args: [true] }],
    ]);
  });

  it("routes completed touch area swipes and alarm indicator taps to their own event types", () => {
    const main = screen("Example", [
      item("touch", "unsupported", { objectType: "HmiTouchArea" }),
      item("alarm", "unsupported", { objectType: "HmiAlarmIndicator" }),
    ]);
    const scene = buildViewScene(main, { screens: [main], faceplates: new Map() }, new Map());
    const onScriptEvent = vi.fn();
    act(() => root.render(<ScreenScene scene={scene} language="en-US" selection={null}
      selectItem={vi.fn()} onScriptEvent={onScriptEvent} />));
    const emit = (id: string, type: string, x: number) => {
      host.querySelector<HTMLElement>(`[data-render-item="${id}"]`)!.dispatchEvent(
        new PointerEvent(type, { bubbles: true, pointerId: 2, pointerType: "touch", clientX: x, clientY: 14 }),
      );
    };
    act(() => {
      emit("touch", "pointerdown", 50);
      emit("touch", "pointercancel", 12);
      emit("touch", "pointerdown", 50);
      emit("touch", "pointerup", 12);
      emit("alarm", "pointerdown", 50);
      emit("alarm", "pointerup", 50);
    });
    expect(onScriptEvent.mock.calls).toEqual([
      ["touch", { name: "Down", args: [50, 14, 0, 1] }],
      ["touch", { name: "Down", args: [50, 14, 0, 1] }],
      ["touch", { name: "GestureDetected", args: [1] }],
      ["alarm", { name: "AlarmStateTapped", args: [] }],
    ]);
  });

  it("measures operator geometry only on layout changes and pairs focus loss after a scripted move", () => {
    const events = vi.fn();
    const active = item("moving", "rectangle", { objectType: "HmiRectangle" });
    const main = screen("Example", [active]);
    const scene = buildViewScene(main, { screens: [main], faceplates: new Map() }, new Map());
    const render = (view: typeof scene) => act(() => root.render(
      <ScreenScene scene={view} language="en-US" selection={null} selectItem={vi.fn()} onScriptEvent={events} />,
    ));
    render(scene);
    const surface = host.querySelector<HTMLElement>("[data-render-screen]")!;
    const moving = host.querySelector<HTMLElement>('[data-render-item="moving"]')!;
    vi.spyOn(surface, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 0, 100, 100));
    const measured = vi.spyOn(moving, "getBoundingClientRect").mockReturnValue(new DOMRect(10, 10, 40, 40));
    act(() => moving.focus());
    measured.mockClear();
    render({ ...scene, byId: new Map(scene.byId) });
    expect(measured).not.toHaveBeenCalled();
    const moved = { ...main, items: [{ ...active, box: { ...active.box, x: 120 } }] };
    measured.mockReturnValue(new DOMRect(120, 10, 40, 40));
    render(buildViewScene(moved, { screens: [moved], faceplates: new Map() }, new Map()));
    expect(document.activeElement).not.toBe(moving);
    expect(events.mock.calls).toEqual([
      ["moving", { name: "Activated", args: [] }],
      ["moving", { name: "Deactivated", args: [] }],
    ]);
  });

  it("uses the physical tap target, sends keys only for the focused item, and excludes badges and disabled items", () => {
    const active = item("active", "button");
    const disabled = item("disabled", "button", { effective: { Enabled: false } });
    const main = screen("Example", [active, disabled]);
    const scene = buildViewScene(main, { screens: [main], faceplates: new Map() }, new Map());
    const onScriptEvent = vi.fn();
    act(() => root.render(<ScreenScene scene={scene} language="en-US" selection={null}
      selectItem={vi.fn()} onScriptEvent={onScriptEvent} renderScriptBadge={({ id }) => id === "active"
        ? <button data-script-badge="warning">Problem</button> : null} />));

    const surface = host.querySelector<HTMLElement>("[data-render-screen]")!;
    const first = host.querySelector<HTMLElement>('[data-render-item="active"]')!;
    const second = host.querySelector<HTMLElement>('[data-render-item="disabled"]')!;
    const badge = host.querySelector<HTMLElement>("[data-script-badge]")!;
    vi.spyOn(surface, "getBoundingClientRect").mockReturnValue(new DOMRect(10, 20, 200, 130));
    vi.spyOn(first, "getBoundingClientRect").mockReturnValue(new DOMRect(20, 30, 60, 40));
    vi.spyOn(badge, "getBoundingClientRect").mockReturnValue(new DOMRect(20, 30, 12, 12));
    const emitPointer = (element: HTMLElement, type: string, pointerType = "mouse") => element.dispatchEvent(
      new PointerEvent(type, { bubbles: true, pointerId: 1, pointerType, clientX: 30, clientY: 50, altKey: true }),
    );
    const emitKey = (element: HTMLElement, type: string) => element.dispatchEvent(
      new KeyboardEvent(type, { bubbles: true, key: "A", keyCode: 65, shiftKey: true, altKey: true }),
    );
    // Simulate implicit touch capture: the actual pointer is over the badge, but events still target the first item.
    const descriptor = Object.getOwnPropertyDescriptor(document, "elementFromPoint");
    const physicalHit = vi.fn().mockReturnValueOnce(first).mockReturnValueOnce(badge);
    Object.defineProperty(document, "elementFromPoint", { configurable: true, value: physicalHit });
    try {
      act(() => {
        emitPointer(first, "pointerdown");
        emitPointer(first, "pointerup");
        emitPointer(first, "pointerdown", "touch");
        emitPointer(first, "pointerup", "touch");
        emitPointer(first, "contextmenu");
        emitKey(first, "keydown");
        first.focus();
        emitKey(first, "keydown");
        emitKey(first, "keyup");
        badge.focus();
        emitKey(badge, "keydown");
        emitPointer(badge, "pointerdown");
        emitPointer(badge, "pointerup");
        emitPointer(badge, "contextmenu");
        emitPointer(second, "pointerdown");
        emitPointer(second, "pointerup");
        emitPointer(second, "contextmenu");
      });
    } finally {
      if (descriptor) Object.defineProperty(document, "elementFromPoint", descriptor);
      else Reflect.deleteProperty(document, "elementFromPoint");
    }

    expect(onScriptEvent.mock.calls).toEqual([
      ["active", { name: "Down", args: [40, 60, 4, 16] }],
      ["active", { name: "Up", args: [40, 60, 4, 16] }],
      ["active", { name: "Tapped", args: [40, 60, 4, 16] }],
      ["active", { name: "Down", args: [40, 60, 4, 1] }],
      ["active", { name: "Up", args: [40, 60, 4, 1] }],
      ["active", { name: "ContextTapped", args: [40, 60, 4, 18] }],
      ["active", { name: "KeyDown", args: [65, 6] }],
      ["active", { name: "KeyUp", args: [65, 6] }],
    ]);
  });

  it.each([
    { key: "Enter", code: 13, trigger: 256 },
    { key: " ", code: 32, trigger: 257 },
  ])("delivers $key to a rectangle in key order and cancels activation on focus loss", ({ key, code, trigger }) => {
    const main = screen("Example", [item("rect", "rectangle", { objectType: "HmiRectangle" })]);
    const scene = buildViewScene(main, { screens: [main], faceplates: new Map() }, new Map());
    const onScriptEvent = vi.fn();
    act(() => root.render(<ScreenScene scene={scene} language="en-US" selection={null}
      selectItem={vi.fn()} onScriptEvent={onScriptEvent} isScriptFocusTarget={() => true} />));
    const target = host.querySelector<HTMLElement>('[data-render-item="rect"]')!;
    vi.spyOn(target, "getBoundingClientRect").mockReturnValue(new DOMRect(30, 50, 40, 20));
    const keyEvent = (type: string) => target.dispatchEvent(
      new KeyboardEvent(type, { bubbles: true, key, keyCode: code }),
    );
    act(() => {
      target.focus();
      keyEvent("keydown");
      keyEvent("keyup");
      keyEvent("keydown");
      target.blur();
      target.focus();
      keyEvent("keyup");
    });
    expect(onScriptEvent.mock.calls).toEqual([
      ["rect", { name: "Activated", args: [] }],
      ["rect", { name: "KeyDown", args: [code, 0] }],
      ["rect", { name: "KeyUp", args: [code, 0] }],
      ["rect", { name: "Tapped", args: [50, 60, 0, trigger] }],
      ["rect", { name: "KeyDown", args: [code, 0] }],
      ["rect", { name: "Deactivated", args: [] }],
      ["rect", { name: "Activated", args: [] }],
      ["rect", { name: "KeyUp", args: [code, 0] }],
    ]);
  });

  it("pairs Enter Down and Up around its ordinary key events with one tap even when Enter repeats", () => {
    const main = screen("Example", [item("button", "button")]);
    const scene = buildViewScene(main, { screens: [main], faceplates: new Map() }, new Map());
    const onScriptEvent = vi.fn();
    act(() => root.render(<ScreenScene scene={scene} language="en-US" selection={null}
      selectItem={vi.fn()} onScriptEvent={onScriptEvent} />));

    const surface = host.querySelector<HTMLElement>("[data-render-screen]")!;
    const button = host.querySelector<HTMLElement>('[data-render-item="button"]')!;
    vi.spyOn(surface, "getBoundingClientRect").mockReturnValue(new DOMRect(10, 20, 200, 130));
    vi.spyOn(button, "getBoundingClientRect").mockReturnValue(new DOMRect(30, 50, 40, 20));
    act(() => {
      button.focus();
      button.dispatchEvent(new KeyboardEvent("keydown", {
        bubbles: true, key: "Enter", keyCode: 13, ctrlKey: true,
      }));
      button.dispatchEvent(new KeyboardEvent("keydown", {
        bubbles: true, key: "Enter", keyCode: 13, ctrlKey: true, repeat: true,
      }));
      button.dispatchEvent(new KeyboardEvent("keyup", {
        bubbles: true, key: "Enter", keyCode: 13, shiftKey: true,
      }));
    });

    expect(onScriptEvent.mock.calls).toEqual([
      ["button", { name: "Down", args: [80, 80, 1, 256] }],
      ["button", { name: "KeyDown", args: [13, 1] }],
      ["button", { name: "KeyDown", args: [13, 1] }],
      ["button", { name: "KeyUp", args: [13, 2] }],
      ["button", { name: "Up", args: [80, 80, 2, 256] }],
      ["button", { name: "Tapped", args: [80, 80, 2, 256] }],
    ]);
  });

  it("focuses the requested canvas's native input once even when another canvas has the same item ID", () => {
    const ref = { scope: "device", path: "Level" };
    const field = item("same", "io", {
      raw: { IOFieldType: "InputOutput" },
      field: { value: 80, format: "{B8,4}", unit: {} },
      bindingResults: {
        ProcessValue: {
          status: "resolved", strategy: "direct", value: 80, message: "Tag",
          tag: { name: "Level", dataType: "Byte", source: "start", value: 80, ref },
        },
      },
    });
    const primary = screen("primary", [item("same", "button")]);
    const popup = screen("popup", [field]);
    const model = { screens: [primary, popup], faceplates: new Map() };
    const primaryScene = buildViewScene(primary, model, new Map());
    const popupScene = buildViewScene(popup, model, new Map());
    const onScriptEvent = vi.fn();
    const write = () => ({ ok: true as const });
    const selectItem = vi.fn();
    const paint = (focusRequest?: ScreenSceneFocusRequest, running = true) => act(() => root.render(
      <>
        <ScreenScene scene={primaryScene} language="en-US" selection={null}
          selectItem={selectItem} onScriptEvent={onScriptEvent} />
        <ScreenScene scene={popupScene} language="en-US" selection={null} selectItem={selectItem}
          onWriteTag={write} onScriptEvent={running ? onScriptEvent : undefined} focusRequest={focusRequest} />
      </>,
    ));

    paint();
    const button = host.querySelector<HTMLElement>('[data-render-screen="primary"] [data-render-item="same"]')!;
    const input = host.querySelector<HTMLInputElement>('[data-render-screen="popup"] input')!;
    const request = { nodeId: "same" };
    act(() => button.focus());
    paint(request);
    expect(document.activeElement).toBe(input);
    act(() => button.focus());
    paint(request);
    expect(document.activeElement).toBe(button);

    paint({ ...request }, false);
    expect(document.activeElement).toBe(button);
    paint({ ...request });
    expect(document.activeElement).toBe(input);
    expect(selectItem).not.toHaveBeenCalled();
  });

  it.each([
    { exported: undefined, bound: "0", editorOpacity: "1" },
    { exported: "0.6", bound: "0", editorOpacity: "0.6" },
    { exported: "0", bound: "0", editorOpacity: "0" },
    { exported: "0.6", bound: "0.25", editorOpacity: "0.25" },
  ])("paints a nested polygon in Editor with opacity $editorOpacity (exported $exported, bound $bound)", ({
    exported, bound, editorOpacity,
  }) => {
    const definitionPath = "faceplates/indicator/definition.json";
    const definition = normalizeFaceplate({
      faceplate: { properties: { Width: 60, Height: 40 } },
      interface: [{ name: "Input", localTagName: "Level" }],
      localTags: [{ name: "Level", dataType: "Real" }],
      screenItems: [
        { type: "HmiGroup", elementId: 1, properties: { Visible: false, ContainedItems: { item: [2] } } },
        {
          type: "HmiPolygon", elementId: 2,
          properties: {
            Left: 4, Top: 7, Points: { item: [-2, 0, 14, 0, 6, 12] }, BackColor: 0xff3683ac,
            ...(exported !== undefined ? { Opacity: exported } : {}),
          },
          dynamics: { Opacity: { dynamicType: "TagDynamic", tagDynamic: { tag: { name: "Level" } } } },
        },
      ],
    }, "Indicator", definitionPath, ["en-US"]);
    const main = screen("Example", [item("instance", "faceplate", {
      faceplate: { type: "Indicator", definitionPath, interface: { Input: { tag: "Sensor" } } },
    })], { sourcePath: "Device/Screens/example.screen.hmi.yml" });
    const model = { screens: [main], faceplates: new Map([[definitionPath, definition]]) };
    const atRest = createAtRestResolver([{
      path: "source/Device/HMI Tags/Signals.yml", name: "Signals",
      tags: [{ name: "Sensor", dataType: "Real", startValue: bound, members: [] }],
    }]);
    const editor = buildViewScene(main, model, new Map(), atRest, { mode: "editor", visibility: new Map() });
    const resting = buildViewScene(main, model, new Map(), atRest, {
      mode: "at-rest", visibility: new Map([['["instance","1"]', true]]),
    });
    const selectItem = vi.fn<(id: string) => void>();
    const polygonElement = () => host.querySelector<HTMLElement>('[data-render-kind="polygon"]');

    act(() => root.render(<ScreenScene scene={editor} language="en-US" selection={null} selectItem={selectItem} />));
    expect(editor.byId.get('["instance","2"]')?.item.provenance.Opacity).toBe("binding");
    expect(editor.byId.get('["instance","2"]')?.item.style.opacity).toBe(Number(bound));
    expect(polygonElement()?.querySelector("polygon")?.getAttribute("points")).toBe("0,0 16,0 8,12");
    expect(polygonElement()?.querySelector("polygon")?.getAttribute("fill")).toBe("#3683ac");
    expect(polygonElement()?.style.opacity).toBe(editorOpacity);

    act(() => root.render(<ScreenScene scene={resting} language="en-US" selection={null} selectItem={selectItem} />));
    expect(polygonElement()?.style.opacity).toBe(bound);
  });

  it("qualifies nested IDs, applies each instance's linked text, and stops a screen cycle", () => {
    const definitionPath = "faceplates/label/definition.json";
    const windowItem = item("outer", "window", { window: { screenName: "Inside" } });
    const main = screen("Outside", [windowItem]);
    const inside = screen("Inside", [
      item("label-a", "faceplate", {
        faceplate: { type: "Label", definitionPath, interface: { Heading: { "en-US": "Instance text" } } },
      }),
      item("label-b", "faceplate", {
        faceplate: { type: "Label", definitionPath, interface: {} },
      }),
      item("return", "window", { window: { screenName: "Outside" } }),
    ]);
    const definition = screen("Label", [
      item("heading", "text", {
        dialect: "faceplate",
        raw: {
          dynamics: {
            Text: {
              dynamicType: "PropertyLinkDynamic",
              propertyLinkDynamic: { optionalName: { name: "Heading" } },
            },
          },
        },
      }),
    ], { width: 60, height: 30, interfaceDefaults: { Heading: { "en-US": "Default text" } } });
    const model: RenderModel = { screens: [main, inside], faceplates: new Map([[definitionPath, definition]]) };
    const scene = buildViewScene(main, model, new Map());
    const selectItem = vi.fn<(id: string) => void>();
    act(() => root.render(<ScreenScene scene={scene} language="en-US" selection={null} selectItem={selectItem} />));

    const headings = [...host.querySelectorAll<HTMLElement>('[data-render-kind="text"]')];
    expect(headings.map((heading) => heading.textContent)).toEqual(["Instance text", "Default text"]);
    expect(new Set(headings.map((heading) => heading.dataset.renderItem)).size).toBe(2);
    expect(scene.issues).toContainEqual({ code: "embed-cycle", selectionId: '["outer","return"]', detail: "Outside" });
    act(() => headings[0]?.click());
    expect(selectItem).toHaveBeenCalledWith('["outer","label-a","heading"]');
    expect(host.querySelectorAll("[data-render-embed]")).toHaveLength(3);
  });

  it.each([
    { verticalAlignment: undefined, top: "0px" },
    { verticalAlignment: "Center", top: "25px" },
    { verticalAlignment: "Bottom", top: "50px" },
  ])("places a scaled screen window at $top with alignment $verticalAlignment", ({ verticalAlignment, top }) => {
    const inside = normalizeScreen({
      name: "Inside", sourcePath: "Inside.screen.hmi.yml", width: 200, height: 100, diagnostics: [],
      root: {
        id: "Inside", name: "Inside", objectType: "HmiScreen", kind: "screen", visible: true,
        faceplateType: null, geometry: null, children: [],
        properties: verticalAlignment ? { VerticalAlignment: verticalAlignment } : {},
      },
    }, ["en-US"]);
    const main = screen("Outside", [item("window", "window", {
      box: { x: 8, y: 12, width: 100, height: 100 },
      window: { screenName: inside.name, adaption: "ScreenToWindow" },
    })]);
    const scene = buildViewScene(main, { screens: [main, inside], faceplates: new Map() }, new Map());
    const selectItem = vi.fn<(id: string) => void>();

    act(() => root.render(<ScreenScene scene={scene} language="en-US" selection={null} selectItem={selectItem} />));

    const embed = host.querySelector<HTMLElement>("[data-render-embed]");
    expect(embed?.style.top).toBe(top);
  });

  it.each([0, 180])("top-aligns a fitted faceplate at %s degrees", (angle) => {
    const definitionPath = "faceplates/Switch/definition.json";
    const definition = normalizeFaceplate({
      faceplate: { properties: { Width: 37, Height: 32 } },
      screenItems: [],
    }, "Switch", definitionPath, ["en-US"]);
    const placement = item("switch", "faceplate", {
      box: { x: 8, y: 12, width: 37, height: 41 },
      faceplate: { type: "Switch", definitionPath, interface: {} },
      ...(angle ? { transform: { angle, pivotX: 18.5, pivotY: 20.5 } } : {}),
    });
    const main = screen("Outside", [placement]);
    const scene = buildViewScene(main, { screens: [main], faceplates: new Map([[definitionPath, definition]]) }, new Map());

    act(() => root.render(<ScreenScene scene={scene} language="en-US" selection={null} selectItem={vi.fn()} />));

    const container = host.querySelector<HTMLElement>('[data-render-item="switch"]');
    const embed = container?.querySelector<HTMLElement>("[data-render-embed]");
    expect(embed?.style.left).toBe("0px");
    expect(embed?.style.top).toBe("0px");
    expect(embed?.style.transform).toBe("scale(1)");
    expect(container?.style.transform).toBe(angle ? "rotate(180deg)" : "");
    expect(container?.style.transformOrigin).toBe(angle ? "18.5px 20.5px" : "");
  });

  it("selects hidden diagnostics without painting the hidden item", () => {
    const missing = item("graphic", "graphic", {
      visible: false,
      image: { name: "Example bitmap", stretch: "uniform" },
    });
    const main = screen("Example", [missing]);
    const scene = buildViewScene(main, { screens: [main], faceplates: new Map() }, new Map());
    expect(scene.issues).toContainEqual({ code: "missing-graphic", selectionId: "graphic", detail: "Example bitmap" });
    const selectItem = vi.fn<(id: string) => void>();

    act(() => root.render(<ScreenScene scene={scene} language="en-US" selection="graphic" selectItem={selectItem} />));
    expect(host.querySelector('[data-render-item="graphic"]')?.getAttribute("data-render-selected")).toBe("true");
    expect(host.textContent).not.toContain("Example bitmap");
    act(() => root.render(
      <ScreenScene scene={scene} language="en-US" selection="graphic" selectItem={selectItem} showHidden />,
    ));
    const revealed = host.querySelector('[data-render-item="graphic"]');
    expect(revealed?.classList.contains("render-item--hidden")).toBe(true);
    expect(revealed?.textContent).not.toContain("Example bitmap");
  });

  it("requests only the neighbor in a partial graphic preview", async () => {
    vi.stubGlobal("URL", class extends URL {
      static override createObjectURL = () => "blob:http://localhost/graphic";
      static override revokeObjectURL = vi.fn();
    });
    vi.stubGlobal("Image", class { src = ""; decode = () => Promise.resolve(); });
    const sourcePath = "Demo/Panel/Screens/Overview.screen.hmi.yml";
    const source = readFileSync("../tests/fixtures/producer-rdf/graphic-identity/Overview.screen.hmi.yml", "utf8");
    const graphics = [7, 11].map((id) => ({
      id, name: null, file: `graphics/graphic-${id}.png`, format: "png" as const,
      width: 1, height: 1, bytes: 1, sha256: "a".repeat(64),
    }));
    const requests: string[] = [];
    const entries = new Map(graphics.map(({ file, id }) => [file, {
      path: file, read: () => Promise.resolve(""), readBytes: () => {
        requests.push(file);
        return Promise.resolve(Uint8Array.of(id));
      },
    }]));
    const model = normalizeBundle({
      manifest: {
        schemaVersion: "0.3", name: "Partial preview", createdAt: "2026-01-01T00:00:00Z",
        source: { tiaVersion: "V21.1", project: null, hmiDevice: null, deviceType: "PcRuntime" },
        languages: ["en-US"], registry: null, contents: { screens: [], faceplates: [], scenarios: [], sources: [] },
      },
      screens: [projectVciScreen({ sourcePath, source })], faceplates: new Map(), entries,
      graphics: {
        source: { kind: "compiled", device: null, compiledAt: null, tool: null }, graphics,
        diagnostics: [{ code: "unsupported-graphic", name: "graphic-7", id: 9, message: "Unsupported." }],
      },
    });
    const scene = buildViewScene(model.screens[0]!, model, entries);
    await act(async () => {
      root.render(<ScreenScene scene={scene} language="en-US" selection={null} selectItem={vi.fn()} />);
      await Promise.resolve();
    });
    expect(requests).toEqual(["graphics/graphic-11.png"]);
    expect(host.querySelectorAll("img")).toHaveLength(1);
    expect(host.textContent).toContain("GraphicCollection.graphic-7");
  });

  it("loads shared bitmap bytes once and revokes their object URL on disposal", async () => {
    const makeUrl = vi.fn(() => "blob:http://localhost/graphic");
    const revokeUrl = vi.fn();
    vi.stubGlobal("URL", class extends URL {
      static override createObjectURL = makeUrl;
      static override revokeObjectURL = revokeUrl;
    });
    vi.stubGlobal("Image", class {
      src = "";
      decode = () => Promise.resolve();
    });
    const path = "art/logo.png";
    const readBytes = vi.fn(() => Promise.resolve(Uint8Array.of(0, 1, 2)));
    const image = { name: "Example bitmap", path, stretch: "uniform" } as const;
    const main = screen("Example", [item("a", "graphic", { image }), item("b", "graphic", { image })]);
    const scene = buildViewScene(main, { screens: [main], faceplates: new Map() }, new Map([
      [path, { path, read: () => Promise.resolve(""), readBytes }],
    ]));
    const next = screen("Other", []);
    const otherScene = buildViewScene(next, { screens: [next], faceplates: new Map() }, new Map());
    const selectItem = vi.fn<(id: string) => void>();
    await act(async () => {
      root.render(<ScreenScene scene={scene} language="en-US" selection={null} selectItem={selectItem} />);
      await Promise.resolve();
    });
    expect(host.querySelectorAll("img")).toHaveLength(2);
    expect(readBytes).toHaveBeenCalledTimes(1);
    expect(makeUrl).toHaveBeenCalledTimes(1);
    act(() => root.render(<ScreenScene scene={otherScene} language="en-US" selection={null} selectItem={selectItem} />));
    expect(revokeUrl).toHaveBeenCalledWith("blob:http://localhost/graphic");
  });

  it("keeps unaffected URLs and discards an obsolete same-path decode", async () => {
    const retainedPath = "art/retained.png";
    const replacedPath = "art/replaced.png";
    const retainedUrl = "blob:http://localhost/retained";
    const obsoleteUrl = "blob:http://localhost/obsolete";
    const replacementUrl = "blob:http://localhost/replacement";
    const makeUrl = vi.fn<() => string>()
      .mockReturnValueOnce(retainedUrl).mockReturnValueOnce(obsoleteUrl).mockReturnValueOnce(replacementUrl);
    const revokeUrl = vi.fn();
    vi.stubGlobal("URL", class extends URL {
      static override createObjectURL = makeUrl;
      static override revokeObjectURL = revokeUrl;
    });
    let finishObsolete = () => {};
    vi.stubGlobal("Image", class {
      src = "";
      decode = () => this.src === obsoleteUrl
        ? new Promise<void>((resolve) => { finishObsolete = resolve; }) : Promise.resolve();
    });
    const asset = (path: string) => ({
      path, read: () => Promise.resolve(""),
      readBytes: vi.fn(() => Promise.resolve(Uint8Array.of(1))),
    });
    const retained = asset(retainedPath);
    const obsolete = asset(replacedPath);
    const replacement = asset(replacedPath);
    const main = screen("Example", [
      item("retained", "graphic", { image: { name: "Retained", path: retainedPath, stretch: "uniform" } }),
      item("replaced", "graphic", { image: { name: "Replaced", path: replacedPath, stretch: "uniform" } }),
    ]);
    const model = { screens: [main], faceplates: new Map() };
    const render = async (changed: typeof obsolete) => {
      const entries = new Map([[retainedPath, retained], [replacedPath, changed]]);
      const scene = buildViewScene(main, model, entries);
      await act(async () => {
        root.render(<ScreenScene scene={scene} language="en-US" selection={null} selectItem={() => {}} />);
        await Promise.resolve();
      });
    };
    const src = (id: string) => host.querySelector(`[data-render-item="${id}"] img`)?.getAttribute("src");

    await render(obsolete);
    expect(src("retained")).toBe(retainedUrl);
    expect(src("replaced")).toBeUndefined();
    await render(replacement);
    expect(src("retained")).toBe(retainedUrl);
    expect(src("replaced")).toBe(replacementUrl);
    expect(retained.readBytes).toHaveBeenCalledTimes(1);
    expect(replacement.readBytes).toHaveBeenCalledTimes(1);
    expect(revokeUrl.mock.calls).toEqual([[obsoleteUrl]]);

    await act(async () => {
      finishObsolete();
      await Promise.resolve();
    });
    expect(src("replaced")).toBe(replacementUrl);
    act(() => root.render(null));
    expect(revokeUrl.mock.calls).toEqual([[obsoleteUrl], [retainedUrl], [replacementUrl]]);
  });

  it("limits simultaneous bitmap reads and drops the queue on a screen change", async () => {
    const pending: (() => void)[] = [];
    const readBytes = vi.fn(() => new Promise<Uint8Array<ArrayBuffer>>((resolve) => {
      pending.push(() => resolve(Uint8Array.of(0, 1, 2)));
    }));
    const entries = new Map(Array.from({ length: 6 }, (_value, index) => {
      const path = `art/logo-${index}.png`;
      return [path, { path, read: () => Promise.resolve(""), readBytes }];
    }));
    const main = screen("Example", Array.from(entries.keys(), (path) =>
      item(path, "graphic", { image: { name: path, path, stretch: "uniform" } })
    ));
    const next = screen("Other", []);
    const model = { screens: [main, next], faceplates: new Map() };
    const mainScene = buildViewScene(main, model, entries);
    const nextScene = buildViewScene(next, model, entries);
    const selectItem = vi.fn<(id: string) => void>();

    act(() => root.render(<ScreenScene scene={mainScene} language="en-US" selection={null} selectItem={selectItem} />));
    expect(readBytes).toHaveBeenCalledTimes(4);
    await act(async () => {
      root.render(<ScreenScene scene={nextScene} language="en-US" selection={null} selectItem={selectItem} />);
      await Promise.resolve();
    });
    await act(async () => {
      pending.forEach((complete) => complete());
      await Promise.resolve();
    });
    expect(readBytes).toHaveBeenCalledTimes(4);
  });

  it("starts visible bitmap reads before hidden references and retains loaded images when hidden", async () => {
    const url = "blob:http://localhost/graphic";
    const makeUrl = vi.fn(() => url);
    const revokeUrl = vi.fn();
    vi.stubGlobal("URL", class extends URL {
      static override createObjectURL = makeUrl;
      static override revokeObjectURL = revokeUrl;
    });
    vi.stubGlobal("Image", class {
      src = "";
      decode = () => Promise.resolve();
    });
    const started: number[] = [];
    const pending = new Map<number, () => void>();
    const entries = new Map(Array.from({ length: 9 }, (_value, index) => {
      const path = `art/logo-${index}.png`;
      return [path, { path, read: () => Promise.resolve(""), readBytes: () => {
        started.push(index);
        return new Promise<Uint8Array<ArrayBuffer>>((resolve) => {
          pending.set(index, () => resolve(Uint8Array.of(1)));
        });
      } }];
    }));
    function render(visible: readonly number[]) {
      const main = screen("Example", Array.from(entries.keys(), (path, index) =>
        item(String(index), "graphic", { visible: visible.includes(index), image: { name: path, path, stretch: "uniform" } })
      ));
      const scene = buildViewScene(main, { screens: [main], faceplates: new Map() }, entries);
      act(() => root.render(<ScreenScene scene={scene} language="en-US" selection={null} selectItem={() => {}} />));
    }

    render([4, 5, 6, 7, 8]);
    expect(started).toEqual([4, 5, 6, 7]);
    render([0, 5, 6, 7]);
    await act(async () => {
      pending.get(4)!();
      await Promise.resolve();
    });
    expect(started).toEqual([4, 5, 6, 7, 0]);

    render([0, 4, 5, 6, 7]);
    expect(host.querySelector('[data-render-item="4"] img')?.getAttribute("src")).toBe(url);
    expect(started).toEqual([4, 5, 6, 7, 0]);
    expect(revokeUrl).not.toHaveBeenCalled();
    await act(async () => {
      pending.forEach((complete) => complete());
      await Promise.resolve();
    });
  });
});

it("centres aspect-ratio embeds and stretches independently when selected", () => {
  const box = { width: 100, height: 100 };
  const reference = { width: 200, height: 100 };
  expect(embedTransform(box, reference, false)).toEqual({ x: 0, y: 25, scaleX: 0.5, scaleY: 0.5 });
  expect(embedTransform(box, reference, true)).toEqual({ x: 0, y: 0, scaleX: 0.5, scaleY: 1 });
});

it("evaluates aliased faceplate tags in the scope of the containing screen", () => {
  const definitionPath = "faceplates/value/definition.json";
  const main = screen("Example", [
    item("instance", "faceplate", {
      faceplate: { type: "Value", definitionPath, interface: { Input: { tag: "Sensor" } } },
    }),
  ], { sourcePath: "Device/Screens/example.screen.hmi.yml" });
  const definition = screen("Value", [
    item("value", "io", {
      dialect: "faceplate",
      raw: { dynamics: { ProcessValue: { dynamicType: "TagDynamic", tagDynamic: { tag: { name: "Value" } } } } },
    }),
  ], {
    interfaceDefinitions: [{ name: "Input", localTagName: "Value" }],
    localTags: [{ name: "Value", dataType: "Real" }],
  });
  const atRest = createAtRestResolver([{
    path: "source/Device/HMI Tags/Signals.yml",
    name: "Signals",
    tags: [{ name: "Sensor", dataType: "Real", startValue: "27.5", members: [] }],
  }]);
  const scene = buildViewScene(main, { screens: [main], faceplates: new Map([[definitionPath, definition]]) }, new Map(), atRest);
  const rendered = scene.byId.get('["instance","value"]')?.item;
  expect(rendered?.field?.value).toBe(27.5);
  expect(rendered?.bindingResults?.ProcessValue?.status).toBe("resolved");
});

it("localizes numeric I/O formats and keeps static values for unknown formats", () => {
  expect(formatIoOutput(13.5, "{F1} °C", "en-US")).toBe("13.5 °C");
  expect(formatIoOutput(13.5, "{F1} °C", "pl-PL")).toBe("13,5 °C");
  expect(formatIoOutput(5, "{0000}", "en-US")).toBe("0005");
  expect(supportsIoFormat("{D,long}")).toBe(false);
  expect(formatIoOutput(20, "{D,long}", "en-US")).toBe("20");
});

it("uses separate SVG arc commands for a full turn and closes segments to the ellipse centre", () => {
  const full = ellipticalPath(80, 40, 0, 360, false);
  const segment = ellipticalPath(80, 40, 0, 90, true);
  expect(full.match(/ A /g)).toHaveLength(2);
  expect(full.startsWith("M 80 20")).toBe(true);
  expect(segment.endsWith("L 40 20 Z")).toBe(true);
});
