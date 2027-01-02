import { readFileSync } from "node:fs";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { Properties } from "../src/components/Properties";
import {
  catalogueTarget, getItemDescription, itemCatalogue, supportsItemCreation, supportsItemGeometry,
  type CatalogueSourceProfile,
} from "../src/editor/catalogue";
import { pcRuntimeCreationValues, pcRuntimeDefaults } from "../src/editor/catalogue/pcRuntimeDefaults";
import { describeItemTypeJson } from "../src/editor/cliBridge";
import { applyObjectOperation } from "../src/editor/objectEdits";
import type { ScreenNode } from "../src/generated/types";
import { strings } from "../src/strings";

describe("item catalogue", () => {
  it("matches the complete Rust CLI catalogue to the editor descriptions", () => {
    const snapshot = new URL("../../rust/src/edits/catalogue.json", import.meta.url);
    const descriptions = Object.keys(itemCatalogue).map(type => JSON.parse(describeItemTypeJson(type)) as unknown);
    expect(JSON.parse(readFileSync(snapshot, "utf8"))).toEqual(descriptions);
  });

  it("keeps the original set of editable object types separate from event-only items", () => {
    expect(Object.keys(itemCatalogue).filter(type => supportsItemGeometry(type))).toEqual([
      "HmiRectangle", "HmiCircle", "HmiLine", "HmiPolyline", "HmiPolygon", "HmiEllipticalArc", "HmiTextItem",
      "HmiTextBox", "HmiIOField", "HmiSymbolicIOField", "HmiButton", "HmiGraphicView", "HmiFaceplateContainer",
      "HmiGroup", "HmiScreenWindow", "HmiToggleSwitch", "HmiBar", "HmiSlider", "HmiCheckBoxGroup", "HmiClock",
    ]);
    for (const item of Object.values(itemCatalogue)) {
      expect(new Set(item.properties.map(({ vciPath }) => vciPath.join("."))).size).toBe(item.properties.length);
      expect(item.events?.map(({ name }) => name) ?? []).not.toContain("None");
    }
  });

  it("exposes additional V21.1 event lists without enabling creation or geometry edits", () => {
    const types = Object.keys(itemCatalogue).filter(type => itemCatalogue[type]?.group === "event-only");
    expect(types).toHaveLength(23);
    for (const type of types) {
      expect(supportsItemCreation(type)).toBe(false);
      expect(supportsItemGeometry(type)).toBe(false);
      expect(getItemDescription(type)?.properties).toEqual([]);
      expect(JSON.parse(describeItemTypeJson(type))).toMatchObject({ type, ...getItemDescription(type) });
    }
    expect(getItemDescription("HmiEllipse")?.vciTypeEvidence).toBe("export");
    expect(getItemDescription("HmiSystemDiagnosisControl")?.vciTypeEvidence).toBe("export");
    expect(getItemDescription("HmiTrendCompanion")?.vciTypeEvidence).toBe("openness");
    const events = (name: string) => getItemDescription(name)?.events?.map(({ name }) => name);
    for (const type of ["HmiEllipse", "HmiCircularArc", "HmiCircleSegment", "HmiEllipseSegment",
      "HmiGauge", "HmiListBox", "HmiRadioButtonGroup"]) {
      expect(events(type)).toEqual(events("HmiRectangle"));
    }
    for (const type of ["HmiAlarmControl", "HmiTrendControl", "HmiFunctionTrendControl", "HmiWebControl"]) {
      expect(events(type)).toEqual(["Activated", "Deactivated", "Initialized", "CommandFired"]);
    }
    expect(events("HmiAlarmLineControl")).toEqual(["Activated", "Deactivated"]);
    expect(events("HmiAlarmIndicator")).toEqual(["AlarmStateTapped"]);
    expect(events("HmiMediaControl")).toContain("Playing");
    expect(events("HmiProcessDiagnosisGraphOverviewControl")).toContain("TIAPortalButtonTapped");
    expect(getItemDescription("HmiTouchArea")?.events).toEqual([
      { name: "GestureDetected", source: "openness" }, { name: "Down", source: "vci-export" },
    ]);
  });

  it.each([
    ["HmiCircularArc", "Tapped"], ["HmiAlarmControl", "Activated"], ["HmiTrendControl", "Deactivated"],
    ["HmiTouchArea", "Down"],
  ])("allows only event edits on an existing %s", (type, event) => {
    const source = `#Version: 2.0
#DirectExport

Screens:
  Pump:
    ObjectType: HmiScreen
    Layers:
      Layer_0:
        ObjectType: HmiLayerPart
        Items:
          Sensor:
            ObjectType: ${type}
            Custom: 17 # keep
`;
    const result = applyObjectOperation({ source }, "Pump", { op: "setEvent", item: "Sensor",
      event, action: { kind: "script", script: 'HMIRuntime.Trace("test");' } });
    expect(result.diagnostics).toEqual([]);
    expect(result.source).toContain("Custom: 17 # keep");
    expect(result.source).toContain("EventName: " + event);
    expect(result.eventModule).toContain('HMIRuntime.Trace("test");');
    const rejected = applyObjectOperation({ source }, "Pump", { op: "deleteItem", item: "Sensor" });
    expect(rejected.source).toBe(source);
    expect(rejected.diagnostics[0]?.code).toBe("locked_item");
    const unsupported = applyObjectOperation({ source }, "Pump", { op: "setEvent", item: "Sensor",
      event: "Up", action: { kind: "script", script: "return;" } });
    expect(unsupported.diagnostics[0]?.code).toBe("unsupported_event");
    expect(unsupported.source).toBe(source);
  });

  it("returns the same descriptions to the CLI and the inspector", () => {
    const type = "HmiIOField";
    expect(JSON.parse(describeItemTypeJson(type))).toEqual({ type, target: catalogueTarget, ...getItemDescription(type) });
    expect(getItemDescription(type)?.properties.find((property) => property.name === "IOFieldType")?.choices).toEqual({
      values: ["Output", "InputOutput"], source: "openness",
    });
    expect(getItemDescription(type)?.events?.map(({ name }) => name)).not.toContain("Down");
    expect(getItemDescription(type)?.events).toContainEqual({ name: "InputFinished", source: "vci-export" });
    expect(getItemDescription("HmiButton")?.events).toContainEqual({ name: "Down", source: "openness" });
    expect(getItemDescription("HmiGroup")?.events).toBeNull();
    for (const unknown of ["HmiText", "HmiSwitch", "constructor", "__proto__"]) {
      expect(describeItemTypeJson(unknown)).toBe("null");
    }
  });

  it("publishes the measured defaults and leaves unverified fields unknown", () => {
    expect(Object.keys(pcRuntimeDefaults)).toHaveLength(18);
    for (const [type, defaults] of Object.entries(pcRuntimeDefaults)) {
      const description = getItemDescription(type);
      expect(description?.vciTypeEvidence).toBe("export");
      for (const [path, value] of Object.entries<unknown>(defaults)) {
        expect(description?.properties.find((property) => property.vciPath.join(".") === path)?.default)
          .toEqual({ value, source: "pc-runtime-probe", kind: "omission" });
      }
    }
    for (const [type, defaults] of Object.entries(pcRuntimeCreationValues)) {
      for (const [name, value] of Object.entries(defaults)) {
        expect(getItemDescription(type)?.properties.find((property) => property.name === name)?.default)
          .toEqual({ value, source: "pc-runtime-probe", kind: "creation" });
      }
    }
    expect(getItemDescription("HmiGroup")?.properties.every((property) => property.default === null)).toBe(true);
    expect(getItemDescription("HmiFaceplateContainer")?.properties.every((property) => property.default === null)).toBe(true);
    expect(getItemDescription("HmiSlider")?.properties.find((property) => property.name === "Left")?.default).toBeNull();
    expect(getItemDescription("HmiClock")?.properties.find((property) => property.name === "DialMode")).toMatchObject({
      kind: "flags", default: { value: "Labels, Ticks", source: "pc-runtime-probe", kind: "omission" },
    });
  });

  it("warns unless the session identifies its target as PC Runtime", () => {
    const node: ScreenNode = { id: "io", name: "Input", objectType: "HmiIOField", kind: "item", visible: true,
      faceplateType: null, properties: {}, geometry: null, children: [] };
    const render = (catalogueSource: CatalogueSourceProfile | null) =>
      renderToStaticMarkup(<Properties node={node} catalogueSource={catalogueSource} faceplates={new Map()} />);
    const warning = strings.inspector.catalogue.uncheckedDevice;
    expect(render(null)).toContain(warning);
    expect(render({ deviceType: "UnifiedComfortPanel", tiaVersion: "V21.1" })).toContain(warning);
    expect(render({ deviceType: "PcRuntime", tiaVersion: "V21" })).toContain(warning);
    expect(render({ deviceType: "PcRuntime", tiaVersion: null })).toContain(warning);
    const supported = render(catalogueTarget);
    expect(supported).not.toContain(warning);
    expect(supported).toContain(strings.inspector.catalogue.title);
    expect(supported).toContain("Output, InputOutput");
    expect(supported).toContain("PC Runtime default");
    expect(supported).toContain("New PC Runtime item 160");
  });
});
