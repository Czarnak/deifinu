import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { Properties } from "../src/components/Properties";
import { catalogueTarget, getItemDescription, itemCatalogue, type CatalogueSourceProfile } from "../src/editor/catalogue";
import { pcRuntimeCreationValues, pcRuntimeDefaults } from "../src/editor/catalogue/pcRuntimeDefaults";
import { describeItemTypeJson } from "../src/editor/cliBridge";
import type { ScreenNode } from "../src/generated/types";
import { strings } from "../src/strings";

describe("item catalogue", () => {
  it("covers the 20 planned VCI discriminators", () => {
    expect(Object.keys(itemCatalogue)).toEqual([
      "HmiRectangle", "HmiCircle", "HmiLine", "HmiPolyline", "HmiPolygon", "HmiEllipticalArc", "HmiTextItem",
      "HmiTextBox", "HmiIOField", "HmiSymbolicIOField", "HmiButton", "HmiGraphicView", "HmiFaceplateContainer",
      "HmiGroup", "HmiScreenWindow", "HmiToggleSwitch", "HmiBar", "HmiSlider", "HmiCheckBoxGroup", "HmiClock",
    ]);
    for (const item of Object.values(itemCatalogue)) {
      expect(new Set(item.properties.map(({ vciPath }) => vciPath.join("."))).size).toBe(item.properties.length);
      expect(item.events?.map(({ name }) => name) ?? []).not.toContain("None");
    }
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
