import { describe, expect, it } from "vitest";
import { parse } from "yaml";
import { readBundle } from "../src/bundle";
import { editScreenJson } from "../src/editor/cliBridge";
import type { DuplicateSeriesOperation } from "../src/editor/itemSeries";
import { previewProjectScreenSeries } from "../src/editor/projectScreenEdits";
import { projectVciScreen } from "../src/editor/projection";
import { editScreen, type ScreenEditResult } from "../src/editor/screenEdits";
import type { Bundle } from "../src/generated/types";
import { memoryEntries, readExampleJson } from "./helpers";

const source = `#Version: 2.0
Screens:
  Pump:
    ObjectType: HmiScreen
    Height: 300
    Width: 900
    Layers:
      Layer_0:
        ObjectType: HmiLayerPart
        Items:
          Motor01:
            ObjectType: HmiGroup
            Left: 20
            Top: 10
            Width: 80
            Height: 40
            Items:
              Lamp:
                ObjectType: HmiRectangle
                Left: 10
                Top: 5
                Width: 30
                Height: 20
                Dynamics:
                  Enabled:
                    ObjectType: HmiTagDynamic
                    Property: Enabled
                    Tag: Motor01Run
                  Visible:
                    ObjectType: HmiTagDynamic
                    Property: Visible
                    TagName: Motor01Run
`;

const series: DuplicateSeriesOperation = {
  op: "duplicateSeries", item: "Motor01", layer: "Layer_0",
  namePattern: "Motor{n}", start: 2, count: 9, padding: 2, dx: 80, dy: 3,
  tagRules: [{ from: "Motor01Run", pattern: "Motor{n}Run" }],
};

function run(operation: DuplicateSeriesOperation, input = source): ScreenEditResult {
  return editScreen({ source: input, batch: { screen: "Pump", operations: [operation] } });
}

async function browserFixture(device: string, capturedName: string, dataType = "Bool", screenSource = source) {
  const sourcePath = "Station/Panel/Screens/Pump.screen.hmi.yml";
  const original = `source/${sourcePath}`;
  const viewPath = "screens/0001.json";
  const tagPath = `source/Station/${device}/HMI tags/Motors.hmi.yml`;
  const base = readExampleJson("bundle.json") as Bundle;
  const view = projectVciScreen({ source: screenSource, sourcePath });
  const manifest: Bundle = {
    ...base,
    schemaVersion: "0.5",
    producer: { name: "Deifinu", version: "0.1.0" },
    source: { ...base.source, tiaVersion: "V21.1", hmiDevice: "Panel" },
    contents: { screens: [viewPath], sources: [original], resources: [tagPath], faceplates: [], scenarios: [] },
  };
  const entries = memoryEntries({
    "bundle.json": JSON.stringify(manifest),
    [original]: screenSource,
    [viewPath]: JSON.stringify(view),
    [tagPath]: `TagTables:
  Motors:
    ObjectType: HmiTagTable
    SimpleTags:
      Motor01Run:
        ObjectType: HmiTag
        DataType: Bool
      ${capturedName}:
        ObjectType: HmiTag
        DataType: ${dataType}
`,
  });
  const read = await readBundle(entries);
  if (!read.ok) throw new Error(read.errors.join("\n"));
  const screen = read.bundle.screens[0];
  if (!screen) throw new Error("Missing browser test screen.");
  return { entries, bundle: read.bundle, screen, viewPath };
}

describe("duplicate as series", () => {
  it("uses the CLI bridge and one deterministic plan for Motor02 through Motor10, preserving Motor01", () => {
    const result = JSON.parse(editScreenJson(JSON.stringify({
      source, batch: { screen: "Pump", operations: [series] },
    }))) as ScreenEditResult;
    expect(result.diagnostics).toEqual([]);
    expect(result.source).toContain(source);
    expect(result.seriesPreview?.map(({ name }) => name)).toEqual([
      "Motor02", "Motor03", "Motor04", "Motor05", "Motor06", "Motor07", "Motor08", "Motor09", "Motor10",
    ]);
    expect(result.seriesPreview?.at(-1)).toEqual({
      index: 10, name: "Motor10", dx: 720, dy: 27,
      children: ["Motor10_Lamp"],
      tags: [{ item: "Motor10_Lamp", from: "Motor01Run", to: "Motor10Run" }],
    });
    expect(result.seriesTags?.at(-1)).toMatchObject({ item: "Motor10_Lamp", tag: "Motor10Run" });
    expect(result.pastedTags).toBeUndefined();
    const output = parse(result.source) as {
      Screens: { Pump: { Layers: { Layer_0: { Items: Record<string, unknown> } } } };
    };
    expect(output.Screens.Pump.Layers.Layer_0.Items.Motor10).toMatchObject({
      Left: 740, Top: 37, Items: {
        Motor10_Lamp: {
          Left: 10, Top: 5, Dynamics: { Enabled: { Tag: "Motor10Run" }, Visible: { TagName: "Motor10Run" } },
        },
      },
    });
  });

  it("rejects collisions and missing or surplus exact mappings without returning partial copies", () => {
    const cases = [
      [run({ ...series, start: 1 }), "duplicate_series_item"],
      [run({ ...series, tagRules: [{ from: "motor01run", pattern: "Motor{n}Run" }] }), "missing_series_tag_rule"],
      [run({ ...series, tagRules: [...series.tagRules, { from: "Missing", pattern: "Motor{n}Missing" }] }), "unused_series_tag_rule"],
      [run({ ...series, dx: 2_147_483_647 }), "series_position_out_of_range"],
    ] as const;
    for (const [result, code] of cases) {
      expect(result).toMatchObject({ source, diagnostics: [{ code }] });
      expect(result.seriesPreview).toBeUndefined();
      expect(result.seriesTags).toBeUndefined();
    }
  });

  it("permits an unbound template with no mappings and does not copy handlers", () => {
    const unbound = source.replace(/ {16}Dynamics:[\s\S]*$/u, "");
    const result = run({ ...series, count: 1, tagRules: [] }, unbound);
    expect(result.diagnostics).toEqual([]);
    expect(result.seriesPreview).toEqual([
      { index: 2, name: "Motor02", dx: 80, dy: 3, children: ["Motor02_Lamp"], tags: [] },
    ]);
    const eventDriven = source.replace("                Dynamics:",
      "                EventHandlers: {Tapped: {Script: VirtualEventModule.Handler}}\n                Dynamics:");
    expect(run(series, eventDriven)).toMatchObject({
      source: eventDriven, diagnostics: [{ code: "unsupported_clipboard_script" }],
    });
  });

  it("uses the same-device exact captured tag names in browser preview", async () => {
    const operation = { ...series, count: 1 };
    const requested = await browserFixture("Panel", "Motor02Run");
    const preview = (fixture: Awaited<ReturnType<typeof browserFixture>>) => previewProjectScreenSeries(
      fixture.entries, fixture.screen, fixture.viewPath, operation, fixture.bundle,
    );
    await expect(preview(requested)).resolves.toMatchObject([
      { name: "Motor02", children: ["Motor02_Lamp"], tags: [{ item: "Motor02_Lamp", to: "Motor02Run" }] },
    ]);
    await expect(preview(await browserFixture("Panel", "Motor02run"))).rejects.toThrow("exact spelling 'Motor02Run'");
    await expect(preview(await browserFixture("AnotherPanel", "Motor02Run"))).rejects.toThrow("exact spelling 'Motor02Run'");
    await expect(preview(await browserFixture("Panel", "Motor02Run", "DInt"))).rejects.toThrow("Motor02_Lamp.Enabled");
  });

  it("validates the inferred visibility property and recognizes dotted explicit properties", async () => {
    const visibilityOnly = source.replace(/^ {18}Enabled:\n(?: {20}.*\n){3}/mu, "");
    const implicit = visibilityOnly.replace(/^ {20}Property: Visible\n/mu, "");
    const dotted = visibilityOnly.replace("Property: Visible", "Property: .Visible");
    const operation = { ...series, count: 1 };
    for (const screenSource of [implicit, dotted]) {
      expect(run(operation, screenSource).seriesTags).toEqual([
        { item: "Motor02_Lamp", tag: "Motor02Run", property: "Visible" },
      ]);
      const { entries, bundle, screen, viewPath } = await browserFixture("Panel", "Motor02Run", "DInt", screenSource);
      await expect(previewProjectScreenSeries(entries, screen, viewPath, operation, bundle)).rejects.toThrow("Motor02_Lamp.Visible");
    }
  });

  it("refuses indirect tag addressing atomically", () => {
    for (const indirect of ["True", "1"]) {
      const indirectSource = source.replace("Property: Enabled", `Property: Enabled\n                    Indirect: ${indirect}`);
      const result = run(series, indirectSource);
      expect(result).toMatchObject({
        source: indirectSource,
        diagnostics: [{ code: "unsupported_series_tag", message: "Duplicate as series cannot retarget indirect tag addressing." }],
      });
      expect(result.seriesPreview).toBeUndefined();
      expect(result.seriesTags).toBeUndefined();
    }
  });
});
