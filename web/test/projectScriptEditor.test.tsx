// @vitest-environment jsdom

import { act, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { OpenedBundle } from "../src/bundle";
import { projectObjects } from "../src/components/ProjectObjectTools";
import { ExpandedScript, ProjectScriptEditor } from "../src/components/ProjectScriptEditor";
import { itemCatalogue } from "../src/editor/catalogue";
import { applyObjectOperation } from "../src/editor/objectEdits";
import { itemEventParameters } from "../src/editor/objectEvents";
import type { EventScriptImport } from "../src/editor/objectEditOperations";
import type { ScreenNode, ScreenView } from "../src/generated/types";
import type { LocalTarget, ScriptSeed } from "../src/scriptEditing/drafts";
import { localScriptSeed, scriptBindings } from "../src/scriptEditing/localScriptSeed";
import { checkSyntax } from "../src/language/syntax";

// Keep the event mode transitions under test independent of the CodeMirror DOM and project persistence.
const controls = vi.hoisted(() => ({ apply: vi.fn(), expand: vi.fn(), save: vi.fn() }));
vi.mock("../src/scriptEditing/projectFacts", () => ({ useEventModules: () => ["Logic"] }));
// Check the same prospective body synchronously in this isolated control fixture.
// The workspace and production browser tests exercise delivery by the worker.
vi.mock("../src/scriptEditing/LanguageTools", () => ({
  useLanguage({ target, text }: { target: LocalTarget; text: string }) {
    const result = checkSyntax({ ...target, path: target.sourcePath, original: "", text });
    const blocked = result.problems.length > 0;
    return { blocked, tools: blocked && <span>Syntax error</span> };
  },
}));
vi.mock("../src/scriptEditing/drafts", () => ({
  useScriptDraft(seed: ScriptSeed) {
    const [value, setValue] = useState({ text: seed.source, imports: [] as readonly EventScriptImport[] });
    return {
      ...controls, busy: false, expanded: false,
      draft: { ...seed, ...value, dirty: Boolean(value.imports.length || value.text !== seed.source), history: {} },
      change: (patch: Partial<typeof value>) => setValue((old) => ({ ...old, ...patch })),
    };
  },
}));
vi.mock("../src/scriptEditing/ScriptCode", () => ({
  ScriptCode: ({ value, label, onChange, readOnly }: {
    value: string; label: string; readOnly: boolean; onChange: (value: string) => void;
  }) => <textarea aria-label={label} value={value} readOnly={readOnly} onInput={(e) => onChange(e.currentTarget.value)} />,
}));

const sourcePath = "HMI_1/Screens/Main.screen.hmi.yml";
const target: LocalTarget = { sourcePath, layer: "L", item: "Pump", kind: "event", binding: "Tapped" };
const eventSource = "export async function Tap(item, x, y, modifiers, trigger) {\r\n\r\nrun();\r\n\r\n}";

function fixture() {
  const node: ScreenNode = {
    id: "pump", name: "Pump", objectType: "HmiRectangle", kind: "item", visible: true,
    faceplateType: null, properties: { EventHandlers: { tap: { EventName: "Tapped", Script: "VirtualEventModule.Tap" } } },
    geometry: null, children: [],
  };
  const screen: ScreenView = {
    name: "Main", sourcePath, width: 640, height: 480, diagnostics: [],
    root: { ...node, name: "Main", kind: "screen", children: [{ ...node, kind: "layer", name: "L", children: [node] }] },
  };
  const events = [{ itemId: "pump", functionName: "Tap", source: eventSource, event: "Tapped" }];
  const bundle = {
    screens: [screen], tagTables: [{ path: "HMI_1/HMI tags/Test", tags: [{ name: "Run", dataType: "Bool", members: [] }] }],
    scriptCatalog: {
      screens: new Map([[sourcePath, { events, dynamizations: [], eventModule: { source: eventSource } }]]),
      globals: new Map([["Logic", { path: "source/HMI_1/Scripts/Logic.hmi.js" }]]),
    },
  } as unknown as OpenedBundle;
  return { bundle, screen, object: projectObjects(screen)[0]!, disabled: false };
}

describe("local script editor", () => {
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
    vi.restoreAllMocks();
    vi.clearAllMocks();
  });

  function choose(label: string, value: string) {
    const select = [...host.querySelectorAll("label")].find((item) => item.querySelector("span")?.textContent === label)!
      .querySelector("select")!;
    act(() => {
      select.value = value;
      select.dispatchEvent(new Event("change", { bubbles: true }));
    });
  }
  function click(text: string) {
    const control = [...host.querySelectorAll("button")].find((b) => b.textContent === text)!;
    expect(control.disabled).toBe(false);
    act(() => control.click());
  }

  it("retains intentional newlines, rejects missing targets and exposes the applied binding to the dialog", () => {
    const { bundle } = fixture();
    expect(localScriptSeed(bundle, target)?.source).toBe("\r\nrun();\r\n");
    expect(localScriptSeed(bundle, { ...target, layer: "missing" })).toBeUndefined();
    const property = { ...target, kind: "property", binding: "Visible" } as const;
    expect(localScriptSeed(bundle, property)?.label).toContain("HMI_1");
    act(() => root.render(<ExpandedScript bundle={bundle} target={property} onCollapse={vi.fn()} />));
    expect(host.textContent).toContain("item, triggerDataSet");
    expect(host.textContent).toContain("Boolean");
    expect(host.querySelector('[aria-label="Property JavaScript"]')).not.toBeNull();
  });

  it("checks freshness of the complete applied handler but leaves siblings independent", () => {
    const { bundle } = fixture();
    const programs = bundle.scriptCatalog.screens.get(sourcePath)!;
    const version = localScriptSeed(bundle, target)?.version;
    programs.eventModule!.source += "\nexport function sibling() {}";
    expect(localScriptSeed(bundle, target)?.version).toBe(version);
    programs.eventModule!.source = eventSource.replace("async ", "");
    programs.events[0]!.source = programs.eventModule!.source;
    expect(localScriptSeed(bundle, target)?.version).not.toBe(version);
  });

  it.each([
    ["HmiRectangle", "KeyDown", "item, keyCode, modifiers"],
    ["HmiScreenWindow", "Activated", "item"],
    ["HmiFaceplateContainer", "Deactivated", "item"],
    ["HmiToggleSwitch", "StateChanged", "item, isAlternate"],
    ["HmiBar", "Tapped", "item, x, y, modifiers, trigger"],
    ["HmiCheckBoxGroup", "KeyUp", "item, keyCode, modifiers"],
    ["HmiSlider", "ContextTapped", "item, x, y, modifiers, trigger"],
    ["HmiClock", "Tapped", "item, x, y, modifiers, trigger"],
  ])("authors %s %s from the event selector", (type, event, parameters) => {
    const data = fixture();
    data.object.node.objectType = type;
    delete data.object.node.properties.EventHandlers;
    data.bundle.scriptCatalog.screens.get(sourcePath)!.events = [];
    act(() => root.render(<ProjectScriptEditor {...data} />));
    choose("Event", event);
    expect(localScriptSeed(data.bundle, { ...target, binding: event })?.readOnly).toBe(false);
    expect(host.querySelector(".project-script-editor__signature code")?.textContent).toBe(`(${parameters})`);
    const editor = host.querySelector<HTMLTextAreaElement>('[aria-label="Event JavaScript"]')!;
    expect(editor.readOnly).toBe(false);
    act(() => {
      editor.value = "run();";
      editor.dispatchEvent(new Event("input", { bubbles: true }));
    });
    click("Apply event");
    expect(controls.apply).toHaveBeenCalledWith();
  });

  it("protects inaccessible handlers and incompatible property bindings", () => {
    const { bundle, object } = fixture();
    delete bundle.scriptCatalog.screens.get(sourcePath)!.events[0]!.source;
    expect(localScriptSeed(bundle, target)?.readOnly).toBe(true);
    object.node.properties.Dynamics = { Visible: { ObjectType: "HmiTagDynamic" } };
    const property = { ...target, kind: "property", binding: "Visible" } as const;
    expect(localScriptSeed(bundle, property)?.readOnly).toBe(true);
    act(() => root.render(<ExpandedScript bundle={bundle} target={property} onCollapse={vi.fn()} />));
    expect(host.querySelector<HTMLTextAreaElement>("textarea")?.readOnly).toBe(true);
    expect(host.textContent).toContain("different type of dynamic binding");
  });

  it("explains how to assign events when a group itself is selected", () => {
    const data = fixture();
    data.object.node.objectType = "HmiGroup";
    act(() => root.render(<ProjectScriptEditor {...data} />));
    expect(host.textContent).toContain("inside the group");
    expect(host.querySelector("select")).toBeNull();
    expect(localScriptSeed(data.bundle, target)).toBeUndefined();
  });

  it("protects duplicate handlers, including prefixed event names", () => {
    const data = fixture();
    data.object.node.properties.EventHandlers = {
      first: { EventName: "Tapped", Script: "VirtualEventModule.Tap" },
      second: { EventName: ".Tapped", Script: "VirtualEventModule.Other" },
    };
    act(() => root.render(<ProjectScriptEditor {...data} />));
    expect(localScriptSeed(data.bundle, target)?.readOnly).toBe(true);
    expect(host.textContent).toContain("Multiple handlers");
    expect(host.textContent).not.toContain("Remove handler");
  });

  it("uses only the selected faceplate's exact interface and tracks changes to the declaration", () => {
    const data = fixture();
    const path = "faceplates/Test/definition.json";
    const containedType = "Test_V_1_0";
    const contentHash = "a".repeat(64);
    const faceplate = {
      reference: { path, contentHash, containedType, type: "Test", version: "1.0" },
      definition: { type: "Test", version: "1.0", compiledName: containedType,
        interfaceEvents: [{ name: "Pulse", params: [{ name: "Code", typeSpecifier: "Int", isArray: false }] }] },
    };
    const { node } = data.object;
    node.objectType = "HmiFaceplateContainer";
    node.faceplateType = containedType;
    node.faceplate = { status: "resolved", path, contentHash };
    data.bundle.faceplates = new Map([[path, faceplate]]);
    act(() => root.render(<ProjectScriptEditor {...data} />));
    choose("Event", "Pulse");
    const pulse = { ...target, binding: "Pulse" };
    const seed = localScriptSeed(data.bundle, pulse);
    expect(seed).toMatchObject({ readOnly: false, eventParameters: "item, Code",
      interfaceParams: [{ name: "Code", type: "Int", isArray: false }] });
    expect(host.querySelector(".project-script-editor__signature code")?.textContent).toBe("(item, Code)");
    faceplate.reference.contentHash = "b".repeat(64);
    expect(localScriptSeed(data.bundle, pulse)).toBeUndefined();
    node.faceplate.contentHash = faceplate.reference.contentHash;
    expect(localScriptSeed(data.bundle, pulse)?.version).not.toBe(seed?.version);
  });

  it("offers and writes each declared object event with the same handler signature", () => {
    const data = fixture();
    delete data.object.node.properties.EventHandlers;
    data.bundle.scriptCatalog.screens.get(sourcePath)!.events = [];
    for (const [type, description] of Object.entries(itemCatalogue)) {
      data.object.node.objectType = type;
      const { events } = scriptBindings(type);
      expect(events, type).toEqual(description.events?.map(event => event.name) ?? []);
      for (const event of events) {
        const label = `${type}.${event}`;
        const source = `#Version: 2.0
Screens:
  Main:
    ObjectType: HmiScreen
    Layers:
      L:
        ObjectType: HmiLayerPart
        Items:
          Pump:
            ObjectType: ${type}
`;
        const result = applyObjectOperation({ source }, "Main", { op: "setEvent", item: "Pump", layer: "L", event,
          action: { kind: "script", script: "run();" } });
        expect(result.diagnostics, label).toEqual([]);
        expect(result.source, label).toContain(`Script: VirtualEventModule.Deifinu_${event}_1`);
        expect(result.eventModule, label).toContain(`function Deifinu_${event}_1(${itemEventParameters(event)})`);
        expect(localScriptSeed(data.bundle, { ...target, binding: event })?.readOnly, label).toBe(false);
      }
    }
  });

  it("protects the binding as well as the source when the arguments do not match", () => {
    const data = fixture();
    data.bundle.scriptCatalog.screens.get(sourcePath)!.events[0]!.event = "KeyDown";
    data.object.node.properties.EventHandlers = { key: { EventName: "KeyDown", Script: "VirtualEventModule.Tap" } };
    act(() => root.render(<ProjectScriptEditor {...data} />));
    choose("Event", "KeyDown");
    expect(host.querySelector<HTMLTextAreaElement>('[aria-label="Event JavaScript"]')?.readOnly).toBe(true);
    expect(host.textContent).not.toContain("Remove handler");
    expect(controls.apply).not.toHaveBeenCalled();
  });

  it("allows explicit removal of a verified handler", () => {
    act(() => root.render(<ProjectScriptEditor {...fixture()} />));
    click("Remove handler");
    expect(controls.apply).toHaveBeenCalledWith({
      op: "setEvent", item: "Pump", layer: "L", event: "Tapped", action: null,
    });
  });

  it("offers a compatible existing function without copying its body", () => {
    const data = fixture();
    data.bundle.scriptCatalog.screens.get(sourcePath)!.eventModule!.source +=
      "\nexport function Keyboard(item, keyCode, modifiers) { run(); }";
    act(() => root.render(<ProjectScriptEditor {...data} />));
    choose("Event", "KeyDown");
    choose("Action", "existing");
    choose("Existing function", "Keyboard");
    click("Apply event");
    expect(controls.apply).toHaveBeenCalledWith({ op: "setEvent", item: "Pump", layer: "L", event: "KeyDown",
      action: { kind: "existing", functionName: "Keyboard" } });
  });

  it("keeps the compact editor and its focus target mounted when Apply changes the export name", () => {
    const data = fixture();
    act(() => root.render(<ProjectScriptEditor {...data} />));
    const control = host.querySelector<HTMLButtonElement>('[aria-label="Expand event script"]')!;
    const editor = host.querySelector('[aria-label="Event JavaScript"]');
    data.bundle.scriptCatalog.screens.get(sourcePath)!.events[0]!.functionName = "Tap2";
    act(() => root.render(<ProjectScriptEditor {...data} bundle={{ ...data.bundle }} />));
    expect(host.querySelector('[aria-label="Expand event script"]')).toBe(control);
    expect(host.querySelector('[aria-label="Event JavaScript"]')).toBe(editor);
  });

  it("keeps live syntax checking, expansion and the same Apply action available in both views", () => {
    const data = fixture();
    act(() => root.render(<ProjectScriptEditor {...data} />));
    act(() => host.querySelector<HTMLButtonElement>('[aria-label="Expand event script"]')!.click());
    expect(controls.expand).toHaveBeenCalledOnce();
    act(() => root.render(<ExpandedScript bundle={data.bundle} target={target} onCollapse={vi.fn()} />));
    const body = host.querySelector("textarea")!;
    const type = (text: string) => act(() => {
      body.value = text;
      body.dispatchEvent(new Event("input", { bubbles: true }));
    });
    type("const = ;");
    expect(host.textContent).toContain("Syntax error");
    expect(host.querySelector<HTMLButtonElement>('[title="Ctrl + Enter"]')?.disabled).toBe(true);
    type("runNow();");
    choose("Import global script", "Logic");
    expect(host.textContent).toContain("module_Logic");
    click("Remove");
    expect(host.textContent).not.toContain("module_Logic");
    click("Apply event");
    expect(controls.apply).toHaveBeenCalledWith();
  });

  it.each(["setTag", "changeScreen"])("keeps typed code and imports through %s and asks before replacement", (action) => {
    const confirm = vi.spyOn(window, "confirm").mockReturnValue(false);
    act(() => root.render(<ProjectScriptEditor {...fixture()} />));
    const body = () => host.querySelector<HTMLTextAreaElement>('[aria-label="Event JavaScript"]')!;
    act(() => {
      body().value = "custom();";
      body().dispatchEvent(new Event("input", { bubbles: true }));
    });
    choose("Import global script", "Logic");
    choose("Action", action);
    if (action === "setTag") choose("Captured tag", "Run");
    else choose("Destination screen", "Main");
    click("Apply event");
    expect(confirm).toHaveBeenCalledOnce();
    expect(controls.apply).not.toHaveBeenCalled();
    choose("Action", "script");
    expect(body().value).toBe("custom();");
    expect(host.textContent).toContain("module_Logic");
    click("Remove handler");
    expect(confirm).toHaveBeenCalledTimes(2);
    expect(controls.apply).not.toHaveBeenCalled();
    choose("Action", action);
    confirm.mockReturnValue(true);
    click("Apply event");
    expect(controls.apply).toHaveBeenCalledWith({
      op: "setEvent", item: "Pump", layer: "L", event: "Tapped",
      action: action === "setTag" ? { kind: "setTag", tag: "Run", value: false } : { kind: "changeScreen", screen: "Main" },
    });
  });

  it("converts a ready action only by request and drops pending imports on confirmed conversion", () => {
    vi.spyOn(window, "confirm").mockReturnValue(true);
    act(() => root.render(<ProjectScriptEditor {...fixture()} />));
    choose("Import global script", "Logic");
    choose("Action", "changeScreen");
    choose("Destination screen", "Main");
    click("Convert to JavaScript");
    expect(host.querySelector<HTMLTextAreaElement>('[aria-label="Event JavaScript"]')?.value).toContain('ChangeScreen("Main"');
    expect(host.textContent).not.toContain("module_Logic");
    expect(controls.apply).not.toHaveBeenCalled();
  });
});
