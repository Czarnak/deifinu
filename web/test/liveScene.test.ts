import { readdir, readFile } from "node:fs/promises";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { readBundle } from "../src/bundle";
import { scriptScenePlacements, snapshotScriptItems } from "../src/components/scriptScene";
import type { ScreenNode } from "../src/generated/types";
import { createLiveResolver, type ScriptResult } from "../src/render/bindings";
import { scenarioInstanceScope, TagStore } from "../src/render/bindings/tagStore";
import {
  normalizeBundle, normalizeFaceplate, normalizeScreen, readScriptItemValue, scriptItemWritableFields, type RenderScreen,
} from "../src/render/normalize";
import {
  buildViewScene, retirePopupTagScopes, updateViewScene, type ScriptItemOverrides, type ScriptResults,
} from "../src/render/view";
import { prepareBundleTagAliases } from "../src/render/view/scene";
import { findTagUses } from "../src/render/view/tagUsage";

function node(id: string, values: Partial<ScreenNode> = {}): ScreenNode {
  return {
    id, name: id, kind: "item", objectType: "HmiRectangle", visible: true,
    children: [], properties: {}, geometry: null, faceplateType: null, ...values,
  };
}

describe("live scene dependency updates", () => {
  it("recognizes an aliased bidirectional toggle state as a writable Bool tag", () => {
    const sourcePath = "source/Station/Panel/Screens/Test.screen.hmi.yml";
    const store = new TagStore([{ path: "source/Station/Panel/TagTables/Globals.tagtable.hmi.yml", name: "Globals",
      tags: [{ name: "Enabled", dataType: "Bool", startValue: "True", members: [] }] }], "en-US");
    const dynamics = { ObjectType: "HmiTagDynamic", Property: "IsAlternateState", Tag: "Enabled",
      "Direction AS HmiDynamicDirection": "BiDirectional" };
    const result = createLiveResolver(store).resolve({
      sourcePath, dialect: "screen", converters: {}, bindings: [],
      raw: { ObjectType: "HmiToggleSwitch", Dynamics: { MeasuredAlias: dynamics } },
    }, undefined, () => undefined);

    expect(result.results?.IsAlternateState).toMatchObject({ status: "resolved", value: true, writable: true });
    expect(result.diagnostics).toEqual([]);
  });
  it("keeps flashing graphics eligible and resolves both static and bound button images", () => {
    const sourcePath = "Station/Panel/Screens/Test.screen.hmi.yml";
    const primary = "art/primary.png";
    const alternate = "art/alternate.png";
    const replacement = "art/replacement.png";
    const entries = new Map([primary, alternate, replacement].map((path) => [path, {
      path, read: () => Promise.resolve(""), readBytes: () => Promise.resolve(Uint8Array.of(1)),
    }]));
    const root = node("root", { kind: "screen", children: [
      node("flashing", { objectType: "HmiGraphicView", properties: {
        Graphic: alternate,
        Dynamics: { Visible: { ObjectType: "HmiFlashingDynamic", Value: true, AlternateValue: false,
          FlashingCondition: "Always", FlashingRate: "Fast" } },
      } }),
      node("static", { objectType: "HmiButton", properties: { Graphic: primary, AlternateGraphic: alternate } }),
      node("dynamic", { objectType: "HmiButton", properties: {
        Graphic: primary,
        Dynamics: { AlternateGraphic: { ObjectType: "HmiTagDynamic", Tag: "Alternate" } },
      } }),
    ] });
    const store = new TagStore([{ path: "source/Station/Panel/HMI Tags/Globals.tagtable.hmi.yml", name: "Globals",
      tags: [{ name: "Alternate", dataType: "WString", startValue: alternate, members: [] }] }], "en-US");
    const screen = normalizeScreen({ name: "Test", sourcePath, width: 640, height: 480, root, diagnostics: [] },
      ["en-US"], undefined, (path) => entries.has(path));
    const model = { screens: [screen], faceplates: new Map() };
    const resolver = createLiveResolver(store);
    let scene = buildViewScene(screen, model, entries, undefined, undefined, { resolver });
    const ref = { scope: store.screenScope(sourcePath), path: "Alternate" };
    store.subscribe((refs) => { scene = updateViewScene(scene, model, entries, undefined, resolver, refs); });

    expect(scene.byId.get("static")?.item.alternateImage?.path).toBe(alternate);
    expect(scene.byId.get("dynamic")?.item.alternateImage?.path).toBe(alternate);
    expect(scene.byId.get("flashing")?.visible).toBe(true);
    expect(scene.images.get(alternate)).toBe(entries.get(alternate));
    expect(store.write(ref, replacement)).toEqual({ ok: true });
    scene = updateViewScene(scene, model, entries, undefined, resolver, [], { slow: false, medium: false, fast: true });
    expect(scene.byId.get("flashing")?.visible).toBe(false);
    expect(scene.images.get(alternate)).toBe(entries.get(alternate));
    expect(scene.byId.get("dynamic")?.item.alternateImage?.path).toBe(replacement);
    expect(scene.images.get(replacement)).toBe(entries.get(replacement));

    expect(store.write(ref, "GraphicCollection.Absent")).toEqual({ ok: true });
    expect(scene.issues).toContainEqual(expect.objectContaining({
      selectionId: "dynamic", code: "missing-alternate-graphic", property: "AlternateGraphic",
    }));
    expect(store.write(ref, "")).toEqual({ ok: true });
    expect(scene.byId.get("dynamic")?.item.alternateImage).toBeUndefined();
    expect(scene.issues).not.toContainEqual(expect.objectContaining({
      selectionId: "dynamic", code: "missing-alternate-graphic",
    }));
  });

  it("preserves unrelated nodes and refreshes the inherited visibility of a bound group", () => {
    const sourcePath = "source/Station/Panel/Screens/Test.screen.hmi.yml";
    const root = node("root", { kind: "screen", children: [
      node("group", { kind: "group", objectType: "HmiGroup", children: [node("child")],
        properties: { Dynamics: { Visible: { ObjectType: "HmiTagDynamic", Tag: "Enabled", Direction: "biDirectional" } } } }),
      node("independent"),
      node("language", { objectType: "HmiIOField", properties: {
        Dynamics: { ProcessValue: { ObjectType: "HmiTagDynamic", Tag: "@CurrentLanguage" } },
      } }),
    ] });
    const store = new TagStore([{ path: "source/Station/Panel/TagTables/Globals.tagtable.hmi.yml", name: "Globals",
      tags: [{ name: "Enabled", dataType: "Bool", startValue: "True", members: [] }] }], "en-US");
    const renderScreen = normalizeScreen({ name: "Test", sourcePath, width: 640, height: 480, root, diagnostics: [] },
      ["en-US", "pl-PL"]);
    const model = { screens: [renderScreen], faceplates: new Map() };
    const resolver = createLiveResolver(store);
    const entries = new Map();
    const full = () => buildViewScene(renderScreen, model, entries, undefined, undefined, { resolver });
    const initial = full();
    let scene = initial;
    store.subscribe((refs) => { scene = updateViewScene(scene, model, entries, undefined, resolver, refs); });
    expect(initial.byId.get("child")?.visible).toBe(true);
    expect(initial.issues).toContainEqual({
      code: "read-only-binding", property: "Visible", selectionId: "group",
      message: "This bidirectional binding is read-only in the simulator.",
    });

    expect(store.write({ scope: store.screenScope(sourcePath), path: "Enabled" }, false)).toEqual({ ok: true });
    expect(scene.byId.get("group")?.visible).toBe(false);
    expect(scene.byId.get("child")?.visible).toBe(false);
    expect(scene.byId.get("child")?.item).toBe(initial.byId.get("child")?.item);
    expect(scene.byId.get("independent")).toBe(initial.byId.get("independent"));
    expect(scene).toEqual(full());

    store.setLanguage("pl-PL");
    expect(scene.byId.get("language")?.item.field?.value).toBe(1045);
    expect(scene).toEqual(full());
  });

  it("re-evaluates an expression and a compiled property link against the same scenario tags", async () => {
    const folder = fileURLToPath(new URL("../../examples/render-demo.deifinu/", import.meta.url));
    const files = await readdir(folder, { recursive: true, withFileTypes: true });
    const opened = await readBundle(files.filter((file) => file.isFile()).map((file) => {
      const path = join(file.parentPath, file.name);
      return { path: relative(folder, path).replaceAll("\\", "/"), read: () => readFile(path, "utf8"),
        readBytes: async () => Uint8Array.from(await readFile(path)) };
    }));
    if (!opened.ok) throw new Error(opened.errors.join("\n"));
    const { bundle } = opened;
    const model = normalizeBundle(bundle);
    const screen = model.screens.find(({ name }) => name === "Dynamics")!;
    const store = new TagStore(bundle.tagTables, "en-US");
    const resolver = createLiveResolver(store, bundle.lists);
    let scene = buildViewScene(screen, model, bundle.entries, undefined, undefined, { resolver });
    store.subscribe((refs) => { scene = updateViewScene(scene, model, bundle.entries, undefined, resolver, refs); });
    const byName = (name: string) => [...scene.byId.values()].find((node) => node.item.name === name)?.item;

    expect(byName("Expression status")?.bindingResults?.BackColor).toMatchObject({
      status: "resolved", matched: 0, reads: [{ name: "DemoBit", value: true }, { name: "DemoRange", value: 3 }],
    });
    expect(byName("Linked panel")?.bindingResults?.BackColor).toMatchObject({
      status: "resolved", matched: 0, tag: { name: "DemoRange", value: 3 },
    });
    expect(byName("Localized status")?.text).toEqual({ "en-US": "Ready" });
    expect(byName("Symbolic status")?.text).toEqual({ "en-US": "Ready" });
    expect(byName("Status symbol")?.image?.path).toBe("graphics/pump-badge.png");
    expect(scene.images.has("graphics/pump-badge.png")).toBe(true);
    expect(store.applyScenario(store.screenScope(screen.sourcePath), { DemoRange: 12, DemoBit: false })).toEqual({ ok: true });
    expect(byName("Expression status")?.bindingResults?.BackColor).toMatchObject({ status: "resolved", matched: "default" });
    expect(byName("Linked panel")?.bindingResults?.BackColor).toMatchObject({
      status: "resolved", matched: "default", tag: { name: "DemoRange", value: 12 },
    });
    expect(byName("Symbolic status")?.text).toEqual({ "en-US": "Needs attention" });
    expect(byName("Status symbol")?.image?.path).toBe("graphics/valve-indicator.svg");
    expect(scene.images.has("graphics/valve-indicator.svg")).toBe(true);
    expect(scene.images.has("graphics/pump-badge.png")).toBe(false);
    store.setLanguage("pl-PL");
    expect(Object.values(byName("Symbolic status")?.text ?? {})).toEqual(["Wymaga uwagi"]);
    expect(scene.issues.some(({ code }) => code === "missing-text-list")).toBe(false);
    const uses = findTagUses(model, bundle.entries, resolver, { scope: store.screenScope(screen.sourcePath), path: "DemoRange" });
    expect(uses.map(({ screenName, name }) => [screenName, name])).toContainEqual(["Dynamics", "Expression status"]);
    expect(uses.some(({ screenName, name }) => screenName === "Stress" && name !== "Linked panel")).toBe(true);
    expect(uses.some(({ name }) => name === "Linked panel")).toBe(false);
    const first = byName("Flashing light")?.bindingResults?.BackColor;
    const firstColor = byName("Flashing light")?.style.fill;
    expect(first).toMatchObject({ flash: { rate: "medium", active: false } });
    expect(byName("Flashing range")?.bindingResults?.BackColor).toMatchObject({ flash: { rate: "fast", active: false } });
    scene = updateViewScene(scene, model, bundle.entries, undefined, resolver, [], { slow: false, medium: true, fast: true });
    expect(byName("Flashing light")?.bindingResults?.BackColor).toMatchObject({ flash: { rate: "medium", active: true } });
    expect(byName("Flashing range")?.bindingResults?.BackColor).toMatchObject({ flash: { rate: "fast", active: true } });
    expect(byName("Flashing light")?.style.fill).not.toEqual(firstColor);
  });

  it("uses empty text for an unset compiled text reference", () => {
    const store = new TagStore([], "en-US");
    const runtime = createLiveResolver(store);
    const input = {
      raw: {}, bindings: [], dialect: "screen" as const, sourcePath: "Test.screen.hmi.yml", converters: {},
    };
    const value = runtime.readInterface(input, store.screenScope(input.sourcePath), "Caption", null, "Ref, 0x1A", () => {});
    expect(value).toEqual({ value: "", dataType: "Ref, 0x1A" });
  });

  it("can apply a saved scenario for an inferred device alias before visiting its screen", () => {
    const sourcePath = "source/Station/Panel/Screens/Untouched.screen.hmi.yml";
    const path = "faceplates/Indicator/1.0/definition.json";
    const container = node("container", {
      objectType: "HmiFaceplateContainer", faceplateType: "Indicator",
      faceplate: { status: "resolved", path, contentHash: null },
      properties: { ".CustomProperties": { ".Input": { Tag: "UnlistedSignal" } } },
    });
    const renderScreen = normalizeScreen({ name: "Untouched", sourcePath, width: 640, height: 480,
      root: node("root", { kind: "screen", children: [container] }), diagnostics: [] }, ["en-US"]);
    const definition = normalizeFaceplate({
      interface: [{ name: "Input", localTagName: "Signal" }],
      localTags: [{ name: "Signal", dataType: "Bool" }],
    }, "Indicator", path, ["en-US"]);
    const store = new TagStore([], "en-US");
    const resolver = createLiveResolver(store);
    prepareBundleTagAliases({ screens: [renderScreen], faceplates: new Map([[path, definition]]) }, resolver);
    const scope = store.screenScope(sourcePath);
    expect(store.applyScenario(scope, { UnlistedSignal: true })).toEqual({ ok: true });
    expect(store.read({ scope, path: "UnlistedSignal" })).toMatchObject({ value: true, source: "simulated" });
  });

  it("snapshots declared faceplate interface properties at invocation time, even without child items", () => {
    const sourcePath = "source/Station/Panel/Screens/Home.screen.hmi.yml";
    const definitionPath = "faceplates/Properties/1.0/definition.json";
    const languages = ["en-US", "pl-PL"];
    const container = (id: string, linked: string, caption?: string) => node(id, {
      objectType: "HmiFaceplateContainer", faceplateType: "Properties",
      faceplate: { status: "resolved", path: definitionPath, contentHash: null },
      properties: { ".CustomProperties": {
        ".Linked": { Tag: linked },
        ".Bound": { Dynamics: { Explicit: { ObjectType: "HmiTagDynamic", Property: ".Bound", Tag: "Process" } } },
        ".Missing": { Tag: "MissingDeviceTag" },
        ".Undeclared": { Value: "accept only declared properties" },
        ...(caption && { ".Caption": { Value: caption } }),
      } },
    });
    const screen = normalizeScreen({ name: "Home", sourcePath, width: 640, height: 480,
      root: node("root", { kind: "screen", children: [
        container("first", "FirstSignal"), container("second", "SecondSignal", "Second caption"),
      ] }), diagnostics: [] }, languages);
    const structured = { child: { enabled: true } };
    let deep: unknown = true;
    for (let depth = 0; depth < 96; depth++) deep = { child: deep };
    const wide = Object.fromEntries(Array.from({ length: 300 }, (_, index): [string, boolean] => [`member${index}`, true]));
    const definition = normalizeFaceplate({
      interface: [
        { name: "Caption", defaultValue: { text: { "en-US": "Caption", "pl-PL": "Napis" } } },
        { name: "Linked", localTagName: "LocalLinked", dataType: "Bool" },
        { name: "Bound", dataType: "Int" },
        { name: "Missing", dataType: "Bool" },
        { name: "TooDeep", defaultValue: deep },
        { name: "TooWide", defaultValue: wide },
        { name: "Structured", defaultValue: structured },
        { name: "Unsupported", defaultValue: new Date(0) },
      ],
      localTags: [{ name: "LocalLinked", dataType: "Bool" }],
    }, "Properties", definitionPath, languages);
    const store = new TagStore([{ path: "source/Station/Panel/HMI Tags/Globals.tagtable.hmi.yml", name: "Globals",
      tags: [
        { name: "FirstSignal", dataType: "Bool", startValue: "False", members: [] },
        { name: "SecondSignal", dataType: "Bool", startValue: "True", members: [] },
        { name: "Process", dataType: "Int", startValue: "7", members: [] },
      ] }], "en-US");
    const resolver = createLiveResolver(store);
    const model = { screens: [screen], faceplates: new Map([[definitionPath, definition]]) };
    const view = buildViewScene(screen, model, new Map(), undefined, undefined, { resolver });
    const first = view.byId.get("first")!.embed!;
    const second = view.byId.get("second")!.embed!;
    expect(first.nodes).toEqual([]);
    expect(second.nodes).toEqual([]);
    expect(first.faceplate?.tagScope).not.toBe(second.faceplate?.tagScope);
    const before = first.faceplate!.snapshotProperties();
    expect(before).toEqual({
      Caption: { "en-US": "Caption", "pl-PL": "Napis" },
      Linked: false, Bound: 7, Missing: undefined, TooDeep: undefined, TooWide: undefined,
      Structured: structured, Unsupported: undefined,
    });
    expect(Object.hasOwn(before, "Missing")).toBe(true);
    expect(Object.hasOwn(before, "TooDeep")).toBe(true);
    expect(Object.hasOwn(before, "TooWide")).toBe(true);
    expect(Object.hasOwn(before, "Undeclared")).toBe(false);
    expect(before.Structured).not.toBe(structured);
    expect(Object.keys(wide)).toHaveLength(300);
    expect(structuredClone(before)).toEqual(before);
    expect(second.faceplate!.snapshotProperties()).toMatchObject({ Linked: true, Caption: "Second caption" });

    expect(store.write({ scope: first.faceplate!.tagScope, path: "LocalLinked" }, true)).toEqual({ ok: true });
    expect(store.write({ scope: store.screenScope(sourcePath), path: "Process" }, 14)).toEqual({ ok: true });
    expect(first.faceplate!.snapshotProperties()).toMatchObject({ Linked: true, Bound: 14 });
    expect(before).toMatchObject({ Linked: false, Bound: 7 });
    expect(buildViewScene(screen, model, new Map()).byId.get("first")?.embed?.faceplate).toBeUndefined();
  });

  it("keeps a protected nested faceplate visible but out of the script scope, even with Enabled overridden", () => {
    const sourcePath = "source/Device/Screens/Main.screen.hmi.yml";
    const outerPath = "faceplates/Outer/1.0/definition.json";
    const innerPath = "faceplates/Inner/1.0/definition.json";
    const main = normalizeScreen({ name: "Main", sourcePath, width: 640, height: 480,
      root: node("root", { kind: "screen", children: [
        node("container", { objectType: "HmiFaceplateContainer", faceplateType: "Outer",
          faceplate: { status: "resolved", path: outerPath, contentHash: null } }),
      ] }), diagnostics: [] }, ["en-US"]);
    const outer = normalizeFaceplate({
      screenItems: [
        { elementId: 1, type: "HmiFaceplateContainer", properties: { Name: "Protected",
          Authorization: { $type: "ChromID", flags: 7, systemId: 3, objectId: 55, elementId: 1 } } },
        { elementId: 2, type: "HmiFaceplateContainer", properties: { Name: "Public" } },
      ],
    }, "Outer", outerPath, ["en-US"], undefined, undefined, undefined, ["1", "2"].map(itemId => ({
      itemId, type: "Inner", version: "1.0", containedType: "Inner_V_1_0", contentHash: "a".repeat(64), path: innerPath,
    })));
    const inner = normalizeFaceplate({
      screenItems: [{ elementId: 3, type: "HmiButton" }],
    }, "Inner", innerPath, ["en-US"]);
    const model = { screens: [main], faceplates: new Map([[outerPath, outer], [innerPath, inner]]) };
    const scene = buildViewScene(main, model, new Map(), undefined, undefined, {
      resolver: createLiveResolver(new TagStore([])),
      scriptOverrides: new Map([[JSON.stringify(["container", "1"]), { sourcePath: outerPath, values: { Enabled: true } }]]),
    });
    const [closed, open] = scene.byId.get("container")!.embed!.nodes;
    expect(closed!.embed!.nodes[0]).toMatchObject({ visible: true, authorizationRequired: true });
    const placements = scriptScenePlacements(scene, new Map([[sourcePath, "root"]]));
    expect(placements.byContainer.has(closed!.id)).toBe(false);
    expect(placements.byNode.has(closed!.embed!.nodes[0]!.id)).toBe(false);
    expect(placements.byContainer.has(open!.id)).toBe(true);
    expect(placements.byNode.has(open!.embed!.nodes[0]!.id)).toBe(true);
    const snapshot = snapshotScriptItems(placements.byContainer.get("container")!, "1", "en-US");
    expect(snapshot.itemId).toBeUndefined();
    expect(snapshot.items.map(entry => entry.name)).toEqual(["Public"]);
  });

  it("isolates popup faceplate locals through nested aliases and saves only the root placement", () => {
    const sourcePath = "source/Station/Panel/Screens/Home.screen.hmi.yml";
    const outerPath = "faceplates/Outer/1.0/definition.json";
    const innerPath = "faceplates/Inner/1.0/definition.json";
    const languages = ["en-US"];
    const screen = normalizeScreen({ name: "Home", sourcePath, width: 640, height: 480,
      root: node("root", { kind: "screen", children: [
        node("container", { objectType: "HmiFaceplateContainer", faceplateType: "Outer",
          faceplate: { status: "resolved", path: outerPath, contentHash: null } }),
      ] }), diagnostics: [] }, languages);
    const outerDefinition = normalizeFaceplate({
      localTags: [{ name: "Local", dataType: "Bool", startValue: "False" }],
      screenItems: [{ elementId: 1, type: "HmiFaceplateContainer" }],
    }, "Outer", outerPath, languages);
    const outer: RenderScreen = { ...outerDefinition, items: [{ ...outerDefinition.items[0]!, faceplate: {
      type: "Inner", definitionPath: innerPath, interface: { Input: { tag: "Local" } },
    } }] };
    const inner = normalizeFaceplate({
      interface: [{ name: "Input", localTagName: "Signal" }],
      localTags: [{ name: "Signal", dataType: "Bool" }],
      screenItems: [{ elementId: 2, type: "HmiRectangle", dynamics: {
        Visible: { dynamicType: "TagDynamic", tagDynamic: { isDirect: true, tag: { name: "Signal" } } },
      } }],
    }, "Inner", innerPath, languages);
    const model = { screens: [screen], faceplates: new Map([[outerPath, outer], [innerPath, inner]]) };
    const store = new TagStore([], "en-US");
    const resolver = createLiveResolver(store);
    const entries = new Map();
    const root = buildViewScene(screen, model, entries, undefined, undefined, { resolver });
    const first = buildViewScene(screen, model, entries, undefined, undefined, { resolver, instanceNamespace: "popup-1" });
    const second = buildViewScene(screen, model, entries, undefined, undefined, { resolver, instanceNamespace: "popup-2" });
    const children = [root, first, second].map((scene) => {
      const nested = scene.byId.get("container")!.embed!.nodes[0]!;
      return { outerScope: nested.tagScope!, inner: nested.embed!.nodes[0]! };
    });
    expect(new Set(children.map(({ outerScope }) => outerScope)).size).toBe(3);
    expect(children.map(({ inner }) => inner.visible)).toEqual([false, false, false]);
    const [rootInstance, firstPopup, secondPopup] = children;
    const address = { rootScreen: sourcePath, route: [{ itemId: "container", targetPath: outerPath }] };
    expect(rootInstance!.outerScope).toBe(scenarioInstanceScope(address));
    const alias = { scope: firstPopup!.inner.tagScope!, path: "Signal" };
    const firstLocal = { scope: firstPopup!.outerScope, path: "Local" };
    expect(store.resolve(alias)).toEqual(firstLocal);
    expect(store.write(alias, true)).toEqual({ ok: true });

    const updated = updateViewScene(first, model, entries, undefined, resolver, [firstLocal]);
    expect(updated.instanceNamespace).toBe("popup-1");
    expect(updated.byId.get(firstPopup!.inner.id)).toMatchObject({ visible: true, tagScope: firstPopup!.inner.tagScope });
    expect(store.read({ scope: secondPopup!.outerScope, path: "Local" })?.value).toBe(false);
    expect(store.write({ scope: rootInstance!.outerScope, path: "Local" }, true)).toEqual({ ok: true });
    expect(store.scenarioInstanceValues(store.screenScope(sourcePath))).toEqual([{ ...address, values: { Local: true } }]);
    retirePopupTagScopes(store, "popup-1");
    expect(store.read(firstLocal)).toBeUndefined();
    expect(store.read(alias)).toBeUndefined();
    expect(store.read({ scope: secondPopup!.outerScope, path: "Local" })?.value).toBe(false);
    expect(store.scenarioInstanceValues(store.screenScope(sourcePath))).toEqual([{ ...address, values: { Local: true } }]);
  });
});

describe("script item overrides", () => {
  const languages = ["en-US", "pl-PL"];
  const path = "source/Station/Panel/Screens";
  const entries = new Map();
  function makeScreen(name: string, children: ScreenNode[]) {
    return normalizeScreen({ name, sourcePath: `${path}/${name}.screen.hmi.yml`, width: 640, height: 480,
      root: node(`${name}-root`, { kind: "screen", children }), diagnostics: [] }, languages);
  }

  it("re-renders dirty unbound items and preserves their overrides after a tag changes", () => {
    const renderScreen = makeScreen("Test", [
      node("group", { kind: "group", objectType: "HmiGroup", children: [
        node("child", { properties: { Visible: true } }),
      ] }),
      node("bound", {
        properties: { Dynamics: { Visible: { ObjectType: "HmiTagDynamic", Tag: "Enabled" } } },
      }),
      node("export-hidden", { properties: { Visible: false } }),
    ]);
    const store = new TagStore([{ path: "source/Station/Panel/TagTables/Globals.tagtable.hmi.yml", name: "Globals",
      tags: [{ name: "Enabled", dataType: "Bool", startValue: "True", members: [] }] }], "en-US");
    const resolver = createLiveResolver(store);
    const model = { screens: [renderScreen], faceplates: new Map() };
    const initial = buildViewScene(renderScreen, model, entries, undefined, undefined, { resolver });
    const scriptOverrides: ScriptItemOverrides = new Map([["group", {
      sourcePath: renderScreen.sourcePath, values: { Visible: false, Enabled: false, Unknown: true },
    }]]);
    let scene = updateViewScene(initial, model, entries, undefined, resolver, [], undefined, ["group"], scriptOverrides);
    const hiddenGroup = scene.byId.get("group")!;
    expect(hiddenGroup.visible).toBe(false);
    expect(hiddenGroup.item.effective.Enabled).toBe(false);
    expect(hiddenGroup.item.provenance).toMatchObject({ Visible: "script", Enabled: "script" });
    expect(scene.issues).toContainEqual(expect.objectContaining({
      code: "unsupported-script-property", selectionId: "group", property: "Unknown",
    }));
    expect(scene.byId.get("child")).toMatchObject({ visible: false, ownVisible: true });
    expect(readScriptItemValue(scene.byId.get("child")!.item, "Visible", "en-US")).toBe(true);
    expect(scene.byId.get("bound")).toBe(initial.byId.get("bound"));
    store.subscribe((refs) => { scene = updateViewScene(scene, model, entries, undefined, resolver, refs); });
    expect(store.write({ scope: store.screenScope(renderScreen.sourcePath), path: "Enabled" }, false)).toEqual({ ok: true });
    expect(scene.byId.get("bound")?.visible).toBe(false);
    expect(scene.byId.get("group")).toBe(hiddenGroup);
    const inspection = buildViewScene(renderScreen, model, entries, undefined, { mode: "editor", visibility: new Map() },
      { resolver, scriptOverrides });
    expect(inspection.byId.get("group")?.visible).toBe(false);
    expect(inspection.byId.get("export-hidden")?.visible).toBe(true);
    scene = updateViewScene(scene, model, entries, undefined, resolver, [], undefined, ["group"], new Map());
    expect(scene.byId.get("group")?.visible).toBe(true);
    expect(scene.byId.get("group")?.item.provenance.Visible).not.toBe("script");
  });

  it("holds the last rendered line end through invalid tag values and clears the note on recovery", () => {
    const renderScreen = makeScreen("Test", [node("line", { objectType: "HmiLine", properties: {
      Dynamics: { EndType: { ObjectType: "HmiTagDynamic", Tag: "Marker" } },
    } })]);
    const store = new TagStore([{ path: "source/Station/Panel/TagTables/Globals.tagtable.hmi.yml", name: "Globals",
      tags: [{ name: "Marker", dataType: "Int", startValue: "0", members: [] }] }], "en-US");
    const resolver = createLiveResolver(store);
    const model = { screens: [renderScreen], faceplates: new Map() };
    let scene = buildViewScene(renderScreen, model, entries, undefined, undefined, { resolver });
    const ref = { scope: store.screenScope(renderScreen.sourcePath), path: "Marker" };
    store.subscribe((refs) => { scene = updateViewScene(scene, model, entries, undefined, resolver, refs); });
    const change = (value: number) => {
      expect(store.write(ref, value)).toEqual({ ok: true });
      return scene.byId.get("line")!.item;
    };
    const note = { code: "invalid-enum-value", property: "EndType", severity: "info" };
    expect(change(3).style.lineEnd).toBe("reversed-arrow");
    const firstInvalid = change(4);
    expect(firstInvalid.style.lineEnd).toBe("reversed-arrow");
    expect(firstInvalid.provenance.EndType).toBe("binding");
    expect(firstInvalid.diagnostics).toContainEqual(expect.objectContaining(note));
    expect(change(6).style.lineEnd).toBe("circle");
    expect(change(7).style.lineEnd).toBe("circle");
    expect(change(0)).toMatchObject({ style: { lineEnd: "line" }, diagnostics: [] });

    scene = updateViewScene(scene, model, entries, undefined, resolver, [], undefined, ["line"], new Map([
      ["line", { sourcePath: renderScreen.sourcePath, values: { EndType: 2 } }],
    ]));
    const afterScript = change(4);
    expect(afterScript.style.lineEnd).toBe("arrow");
    expect(afterScript.provenance.EndType).toBe("script");
    expect(afterScript.diagnostics).toContainEqual(expect.objectContaining(note));
    expect(change(6)).toMatchObject({ style: { lineEnd: "circle" }, diagnostics: [] });
  });

  it("retains script-written line ends and packed colors while a bound shaft is hidden", () => {
    const renderScreen = makeScreen("Test", [node("line", { objectType: "HmiLine", properties: {
      Dynamics: { LineWidth: { ObjectType: "HmiTagDynamic", Tag: "Weight" } },
    } }), node("border", { properties: { BorderColor: "Blue" } })]);
    const store = new TagStore([{ path: "source/Station/Panel/TagTables/Globals.tagtable.hmi.yml", name: "Globals",
      tags: [{ name: "Weight", dataType: "Int", startValue: "0", members: [] }] }], "en-US");
    const resolver = createLiveResolver(store);
    const model = { screens: [renderScreen], faceplates: new Map() };
    const initial = buildViewScene(renderScreen, model, entries, undefined, undefined, { resolver });
    const line = initial.byId.get("line")!.item;
    const border = initial.byId.get("border")!.item;
    expect(scriptItemWritableFields(line)).toEqual(expect.arrayContaining(["LineColor", "StartType", "EndType"]));
    for (const property of ["LineColor", "StartType", "EndType"]) {
      expect(scriptItemWritableFields(border)).not.toContain(property);
      expect(readScriptItemValue(border, property, "en-US")).toBeUndefined();
    }

    let scene = updateViewScene(initial, model, entries, undefined, resolver, [], undefined, ["line"], new Map([
      ["line", { sourcePath: renderScreen.sourcePath, values: { LineColor: 0x800000ff, StartType: 1, EndType: 6 } }],
    ]));
    const hidden = scene.byId.get("line")!.item;
    expect(hidden.style).toMatchObject({ strokeWidth: 0, stroke: "#0000ff80", lineStart: "empty-arrow", lineEnd: "circle" });
    expect(readScriptItemValue(hidden, "LineColor", "en-US")).toBe(0x800000ff);
    expect(readScriptItemValue(hidden, "StartType", "en-US")).toBe(1);
    expect(readScriptItemValue(hidden, "EndType", "en-US")).toBe(6);
    store.subscribe((refs) => { scene = updateViewScene(scene, model, entries, undefined, resolver, refs); });
    expect(store.write({ scope: store.screenScope(renderScreen.sourcePath), path: "Weight" }, 5)).toEqual({ ok: true });
    expect(scene.byId.get("line")!.item.style).toMatchObject({ strokeWidth: 5, stroke: "#0000ff80", lineEnd: "circle" });
  });

  it("converts faceplate text, packed ARGB, and geometry for only the addressed instance", () => {
    const definitionPath = "faceplates/Indicator/1.0/definition.json";
    const definition = normalizeFaceplate({ screenItems: [
      { elementId: 3, type: "HmiButton", properties: {
        Text: { text: { "en-US": "Ready", "pl-PL": "Gotowy" } }, BackColor: 0xff00ff00, Width: 40, Height: 20,
      } },
    ] }, "Indicator", definitionPath, languages);
    const faceplate = (id: string) => node(id, { objectType: "HmiFaceplateContainer", faceplateType: "Indicator",
      faceplate: { status: "resolved", path: definitionPath, contentHash: null } });
    const renderScreen = makeScreen("Test", [faceplate("first"), faceplate("second")]);
    const resolver = createLiveResolver(new TagStore([], "en-US"));
    const model = { screens: [renderScreen], faceplates: new Map([[definitionPath, definition]]) };
    const initial = buildViewScene(renderScreen, model, entries, undefined, undefined, { resolver });
    const first = initial.byId.get("first")!.embed!.nodes[0]!;
    const second = initial.byId.get("second")!.embed!.nodes[0]!;
    expect(first.id).not.toBe(second.id);
    expect(scriptItemWritableFields(first.item)).toContain("Text");
    expect(readScriptItemValue(first.item, "Text", "pl-PL")).toBe("Gotowy");
    expect(readScriptItemValue(first.item, "BackColor", "en-US")).toBe(0xff00ff00);

    const scene = updateViewScene(initial, model, entries, undefined, resolver, [], undefined, [first.id], new Map([
      [first.id, { sourcePath: definitionPath, values: {
        Text: "TextLibrary.literal", BackColor: 0x800000ff, Left: "17", Width: 44,
      } }],
    ]));
    const item = scene.byId.get(first.id)!.item;
    expect(item.box).toMatchObject({ x: 17, width: 44, height: 20 });
    expect(item.style.fill).toBe("#0000ff80");
    expect(item.provenance).toMatchObject({ Text: "script", BackColor: "script", Left: "script", Width: "script" });
    expect(readScriptItemValue(item, "Text", "en-US")).toBe("TextLibrary.literal");
    expect(readScriptItemValue(item, "BackColor", "en-US")).toBe(0x800000ff);
    expect(scene.byId.get(second.id)).toBe(second);
  });

  it("ignores an override for the previous screen when an embedded item reuses its node ID", () => {
    const parent = makeScreen("Parent", [node("window", { objectType: "HmiScreenWindow", properties: { Screen: "Original" } })]);
    const original = makeScreen("Original", [node("shared")]);
    const replacement = makeScreen("Replacement", [node("shared")]);
    const resolver = createLiveResolver(new TagStore([], "en-US"));
    const model = { screens: [parent, original, replacement], faceplates: new Map() };
    const scene = buildViewScene(parent, model, entries, undefined, undefined, { resolver });
    const child = scene.byId.get("window")!.embed!.nodes[0]!;
    const scriptOverrides: ScriptItemOverrides = new Map([
      [child.id, { sourcePath: original.sourcePath, values: { Visible: false } }],
      ["window", { sourcePath: parent.sourcePath, values: { Screen: "Replacement" } }],
    ]);
    const updated = updateViewScene(scene, model, entries, undefined, resolver, [], undefined, ["window", child.id], scriptOverrides);
    expect(updated.byId.get("window")?.embed?.screen).toBe(replacement);
    expect(updated.byId.get(child.id)).toMatchObject({ visible: true, item: { sourcePath: replacement.sourcePath } });
    expect(updated.byId.get(child.id)?.item.provenance.Visible).not.toBe("script");
  });

  it("uses each embedded node's script result and retains static text and styling while pending", () => {
    const parent = makeScreen("Parent", ["first", "second"].map((id) =>
      node(id, { objectType: "HmiScreenWindow", properties: { Screen: "Clock" } })));
    const clock = makeScreen("Clock", [node("clock", { objectType: "HmiTextItem", properties: {
      Text: "Default", ForeColor: 0xff000000,
      Dynamics: { Text: { ObjectType: "HmiScriptDynamic" }, ForeColor: { ObjectType: "HmiScriptDynamic" } },
    } })]);
    const resolver = createLiveResolver(new TagStore([], "en-US"));
    const model = { screens: [parent, clock], faceplates: new Map() };
    const initial = buildViewScene(parent, model, entries, undefined, undefined, { resolver });
    const first = initial.byId.get("first")!.embed!.nodes[0]!;
    const second = initial.byId.get("second")!.embed!.nodes[0]!;
    expect(first.item.text).toEqual({ "en-US": "Default" });
    expect(first.item.bindingResults?.Text).toMatchObject({ status: "pending", strategy: "script" });
    expect(initial.issues).not.toContainEqual(expect.objectContaining({ code: "binding-not-evaluated" }));
    const scriptResults: ScriptResults = new Map<string, {
      sourcePath: string;
      values: Readonly<Record<string, ScriptResult>>;
    }>([
      [first.id, { sourcePath: clock.sourcePath, values: {
        Text: { completedAt: 1_000, value: "TextLibrary.literal" }, ForeColor: { completedAt: 1_010, value: 0x800000ff },
      } }],
      [second.id, { sourcePath: clock.sourcePath, values: {
        Text: { completedAt: 1_020 },
      } }],
    ]);
    const scene = updateViewScene(initial, model, entries, undefined, resolver, [], undefined,
      [first.id, second.id], undefined, scriptResults);
    const firstItem = scene.byId.get(first.id)!.item;
    expect(firstItem.text).toEqual({ "en-US": "TextLibrary.literal" });
    expect(firstItem.style.color).toBe("#0000ff80");
    expect(firstItem.bindingResults?.Text).toMatchObject({
      status: "resolved", strategy: "script", value: "TextLibrary.literal", completedAt: 1_000,
    });
    const secondItem = scene.byId.get(second.id)!.item;
    expect(secondItem.text).toEqual({ "en-US": "Default" });
    expect(secondItem.style.color).toBe("#000000");
    expect(secondItem.bindingResults?.Text).toMatchObject({ status: "pending", strategy: "script", completedAt: 1_020 });
    expect(scene.issues).not.toContainEqual(expect.objectContaining({ code: "binding-not-evaluated" }));
  });

  it("blanks pending text only during a script run and resolves non-text dynamizations", () => {
    const renderScreen = makeScreen("ScriptStyles", [
      node("button", { objectType: "HmiButton", properties: {
        Text: "Static", AlternateText: "Alternate", ForeColor: 0xff225588,
        Font: { ObjectType: "HmiFontPart", Dynamics: { Italic: { ObjectType: "HmiScriptDynamic", Property: "Italic" } } },
        Dynamics: {
          Text: { ObjectType: "HmiScriptDynamic" },
          AlternateText: { ObjectType: "HmiScriptDynamic" },
          ForeColor: { ObjectType: "HmiScriptDynamic" },
        },
      } }),
      node("shape", { properties: { Dynamics: { FillDirection: { ObjectType: "HmiScriptDynamic" } } } }),
    ]);
    const resolver = createLiveResolver(new TagStore([], "en-US"));
    const model = { screens: [renderScreen], faceplates: new Map() };
    const paused = buildViewScene(renderScreen, model, entries, undefined, undefined, { resolver });
    const running = buildViewScene(renderScreen, model, entries, undefined, undefined, { resolver, scriptsRunning: true });
    expect(paused.byId.get("button")?.item).toMatchObject({ text: { "en-US": "Static" }, alternateText: { "en-US": "Alternate" } });
    expect(running.byId.get("button")?.item).toMatchObject({
      text: { "en-US": "" }, alternateText: { "en-US": "" }, style: { color: "#225588" },
      bindingResults: { Text: { status: "pending" }, AlternateText: { status: "pending" } },
    });
    const results: ScriptResults = new Map<string, { sourcePath: string; values: Readonly<Record<string, ScriptResult>> }>([
      ["button", { sourcePath: renderScreen.sourcePath, values: { "Font.Italic": { value: true, completedAt: 1 } } }],
      ["shape", { sourcePath: renderScreen.sourcePath, values: { FillDirection: { value: "TopToBottom", completedAt: 2 } } }],
    ]);
    const updated = updateViewScene(running, model, entries, undefined, resolver, [], undefined,
      ["button", "shape"], undefined, results);
    expect(updated.byId.get("button")?.item).toMatchObject({ text: { "en-US": "" }, style: { font: { italic: true } } });
    expect(updated.byId.get("shape")?.item.effective.FillDirection).toBe("TopToBottom");
  });

  it("releases manual script writes only when a regular binding produces a new value", () => {
    const renderScreen = makeScreen("Bound", [node("item", { properties: {
      Top: 10,
      Dynamics: {
        Visible: { ObjectType: "HmiTagDynamic", Tag: "Enabled" },
        BackColor: { ObjectType: "HmiFlashingDynamic", Value: 0xff0000ff, AlternateValue: 0xffff0000,
          FlashingCondition: "Always", FlashingRate: "Fast" },
      },
    } })]);
    const store = new TagStore([{ path: "source/Station/Panel/TagTables/Globals.tagtable.hmi.yml", name: "Globals",
      tags: [{ name: "Enabled", dataType: "Bool", startValue: "True", members: [] }] }], "en-US");
    const resolver = createLiveResolver(store);
    const model = { screens: [renderScreen], faceplates: new Map() };
    const initial = buildViewScene(renderScreen, model, entries, undefined, undefined, { resolver });
    const scriptOverrides: ScriptItemOverrides = new Map([["item", {
      sourcePath: renderScreen.sourcePath, values: { Visible: true, BackColor: 0xff00ff00, Top: 30 },
    }]]);
    let scene = updateViewScene(initial, model, entries, undefined, resolver, [], undefined, ["item"], scriptOverrides);
    expect(scene.byId.get("item")?.item.provenance).toMatchObject({ Visible: "script", BackColor: "script", Top: "script" });
    expect(scene.scriptOverrides).toBe(scriptOverrides);
    store.subscribe((refs) => { scene = updateViewScene(scene, model, entries, undefined, resolver, refs); });
    const ref = { scope: store.screenScope(renderScreen.sourcePath), path: "Enabled" };
    expect(store.write(ref, false)).toEqual({ ok: true });
    expect(scene.byId.get("item")?.item.provenance).toMatchObject({ Visible: "binding", BackColor: "script", Top: "script" });
    expect(scene.byId.get("item")?.visible).toBe(false);
    expect(scene.scriptOverrides?.get("item")?.values).toEqual({ BackColor: 0xff00ff00, Top: 30 });
    scene = updateViewScene(scene, model, entries, undefined, resolver, [], { slow: false, medium: false, fast: true });
    expect(scene.byId.get("item")?.item.style.fill).toBe("#ff0000");
    expect(scene.byId.get("item")?.item.box.y).toBe(30);
    expect(scene.scriptOverrides?.get("item")?.values).toEqual({ Top: 30 });
  });
});
