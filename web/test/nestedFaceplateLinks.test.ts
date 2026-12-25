import { describe, expect, it } from "vitest";
import type { ScreenNode } from "../src/generated/types";
import { createAtRestResolver, createLiveResolver } from "../src/render/bindings";
import { TagStore } from "../src/render/bindings/tagStore";
import { normalizeFaceplate, normalizeScreen } from "../src/render/normalize";
import { buildViewScene, updateViewScene } from "../src/render/view";
import { resolveInstanceRoute } from "../src/render/view/faceplateInstances";

const sourcePath = "source/Device/Panel/Screens/Home.screen.hmi.yml";
const wrapperPath = "faceplates/Wrapper/definition.json";
const indicatorPath = "faceplates/Indicator/definition.json";
const languages = ["en-US"];
const red = 0xffff0000;
const blue = 0xff0000ff;
const green = 0xff00ff00;
const tag = (name: string, dataType: string, startValue: string) => ({ name, dataType, startValue, members: [] });
const tables = [{ path: "source/Device/Panel/HMI Tags/Devices.tagtable.hmi.yml", name: "Devices", tags: [
  tag("LeftRun", "Bool", "False"), tag("RightRun", "Bool", "True"),
  tag("LeftValue", "DInt", "17"), tag("RightValue", "DInt", "23"), tag("Palette", "UDInt", String(green)),
  // The aliases on the Indicator must resolve through its wrapper even when device tag names collide.
  tag("Active", "Bool", "True"), tag("Count", "DInt", "999"),
] }];

function container(id: string, tint: object): ScreenNode {
  return { id, name: id, kind: "item", objectType: "HmiFaceplateContainer", visible: true,
    children: [], geometry: null, faceplateType: "Wrapper_V_1_0",
    faceplate: { status: "resolved", path: wrapperPath, contentHash: null },
    properties: { ".CustomProperties": {
      ".Active": { Tag: id + "Run" }, ".Count": { Tag: id + "Value" }, ".Tint": tint,
    } } };
}

function modelFor(tint: object = { Value: blue }) {
  const screen = normalizeScreen({ name: "Home", sourcePath, width: 640, height: 480, diagnostics: [],
    root: { id: "home", name: "Home", kind: "screen", objectType: "HmiScreen", visible: true,
      properties: {}, geometry: null, faceplateType: null,
      children: [container("Left", { Value: red }), container("Right", tint)] },
  }, languages);
  const property = (name: string, defaultValue: number) => ({
    $type: "VCS20FaceplateProperty", name, typeSpecifier: "Color, 0x502", isArray: false, defaultValue,
  });
  const wrapper = normalizeFaceplate({
    faceplate: { parts: [{ type: "HmiDynamicPropertyPart", property: 52, elementId: 33 }] },
    interface: [{ name: "Active", localTagName: "Active" }, { name: "Count", localTagName: "Count" }, property("Tint", blue)],
    localTags: [{ name: "Active", dataType: "Bool", objectId: 6 }, { name: "Count", dataType: "DInt", objectId: 7 }],
    screenItems: [{ elementId: 34, type: "HmiFaceplateContainer",
      properties: { Name: "Panel", ".CustomProperties": { ".Run": { Tag: "Active" }, ".Value": { Tag: "Count" } } },
      parts: [{ type: "HmiDynamicPropertyPart", property: 52, elementId: 35, dynamics: { Shade: {
        flags: 1, optionalName: { name: "Shade" }, dynamicType: "PropertyLinkDynamic", valueConverter: null,
        propertyLinkDynamic: { sourceScreenItemElemtId: 33, sourcePropertyId: "_NAMED_PROPERTY_",
          flags: 1, optionalName: { name: "Tint" } },
      } } }],
    }],
  }, "Wrapper", wrapperPath, languages, undefined, undefined, undefined, [{
    itemId: "34", type: "Indicator", version: "1.0", containedType: "Indicator_V_1_0",
    contentHash: "a".repeat(64), path: indicatorPath,
  }]);
  const indicator = normalizeFaceplate({
    interface: [{ name: "Run", localTagName: "Signal" }, { name: "Value", localTagName: "Sample" }, property("Shade", 0)],
    localTags: [{ name: "Signal", dataType: "Bool" }, { name: "Sample", dataType: "DInt" }],
    screenItems: [
      { type: "HmiRectangle", elementId: 1, properties: { BackColor: 0 }, dynamics: {
        Visible: { dynamicType: "TagDynamic", tagDynamic: { tag: { name: "Signal" }, isDirect: true } },
        BackColor: { dynamicType: "PropertyLinkDynamic", propertyLinkDynamic: { optionalName: { name: "Shade" } } },
      } },
      { type: "HmiIOField", elementId: 2, properties: { IOFieldType: "InputOutput" }, dynamics: {
        ProcessValue: { dynamicType: "TagDynamic",
          tagDynamic: { tag: { name: "Sample" }, isDirect: true, direction: "Bidirectional", twoWay: false } },
      } },
    ],
  }, "Indicator", indicatorPath, languages);
  return { screen, model: { screens: [screen], faceplates: new Map([[wrapperPath, wrapper], [indicatorPath, indicator]]) } };
}

function child(scene: ReturnType<typeof buildViewScene>, side: string) {
  return scene.byId.get(side)!.embed!.nodes[0]!.embed!;
}

describe("nested tag aliases and interface property links", () => {
  it("uses the parent placement at rest instead of matching device tags by name", () => {
    const { screen, model } = modelFor();
    const scene = buildViewScene(screen, model, new Map(), createAtRestResolver(tables));
    const left = child(scene, "Left").nodes;
    const right = child(scene, "Right").nodes;
    expect(left[0]!.visible).toBe(false);
    expect(right[0]!.visible).toBe(true);
    expect(left[1]!.item.bindingResults?.ProcessValue).toMatchObject({ status: "resolved", value: 17 });
    expect(right[1]!.item.bindingResults?.ProcessValue).toMatchObject({ status: "resolved", value: 23 });
    expect(left[0]!.item.effective.BackColor).toBe("#ff0000");
    expect(right[0]!.item.effective.BackColor).toBe("#0000ff");
  });

  it("keeps a missing upstream property unresolved even when the child declares a default", () => {
    const { screen, model } = modelFor({ Tag: "MissingPalette" });
    const atRest = buildViewScene(screen, model, new Map(), createAtRestResolver(tables));
    const resting = child(atRest, "Right").nodes[0]!.item;
    expect(resting.diagnostics).toContainEqual(expect.objectContaining({ code: "unresolved-property-link" }));
    const resolver = createLiveResolver(new TagStore(tables));
    const live = child(buildViewScene(screen, model, new Map(), undefined, undefined, { resolver }), "Right");
    expect(live.faceplate!.snapshotProperties().Shade).toBeUndefined();
    expect(live.nodes[0]!.item.bindingResults?.BackColor).toMatchObject({
      status: "unresolved", code: "unresolved-property-link",
    });
  });

  it("tracks live upstream property reads without enabling compiled bidirectional writes", () => {
    const { screen, model } = modelFor({ Dynamics: {
      Palette: { ObjectType: "HmiTagDynamic", Property: ".Tint", Tag: "Palette" },
    } });
    const store = new TagStore(tables);
    const resolver = createLiveResolver(store);
    const scene = buildViewScene(screen, model, new Map(), undefined, undefined, { resolver });
    const left = child(scene, "Left");
    const right = child(scene, "Right");
    expect(left.faceplate!.snapshotProperties()).toEqual({ Run: false, Value: 17, Shade: red });
    expect(right.faceplate!.snapshotProperties()).toEqual({ Run: true, Value: 23, Shade: green });
    const scope = store.screenScope(sourcePath);
    const palette = { scope, path: "Palette" };
    const value = { scope, path: "RightValue" };
    expect(store.resolve({ scope: right.faceplate!.tagScope, path: "Sample" })).toEqual(value);
    expect(right.nodes[1]!.item.processValueReadOnly).toBe(true);
    expect(right.nodes[1]!.item.bindingResults?.ProcessValue).toMatchObject({ value: 23, tag: { ref: value } });
    expect(right.nodes[0]!.item.bindingResults?.BackColor).toMatchObject({
      status: "resolved", strategy: "property-link", value: green, tag: { ref: palette },
    });
    expect(store.write(palette, blue)).toEqual({ ok: true });
    expect(store.write(value, 31)).toEqual({ ok: true });
    const changed = updateViewScene(scene, model, new Map(), undefined, resolver, [palette, value]);
    expect(child(changed, "Left").faceplate!.snapshotProperties()).toEqual({ Run: false, Value: 17, Shade: red });
    expect(child(changed, "Right").faceplate!.snapshotProperties()).toEqual({ Run: true, Value: 31, Shade: blue });
    expect(child(changed, "Right").nodes[0]!.item.bindingResults?.BackColor).toMatchObject({ value: blue });
    const address = { rootScreen: sourcePath, route: [
      { itemId: "Right", targetPath: wrapperPath }, { itemId: "34", targetPath: indicatorPath },
    ] };
    const route = resolveInstanceRoute(model, address, scope, path => store.screenScope(path));
    expect(route).toMatchObject({ registrations: [
      { aliases: { Active: "RightRun", Count: "RightValue" } },
      { aliases: { Signal: "Active", Sample: "Count" } },
    ] });
  });
});
