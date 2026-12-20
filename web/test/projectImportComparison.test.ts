import { describe, expect, it } from "vitest";
import type { BundleEntry } from "../src/bundle";
import {
  compareProjectScreen, compareProjectScript, compareProjectTagTable,
  projectScriptsForComparison, projectTagTablesForComparison,
} from "../src/editor/projectImportComparison";
import { projectVciScreen } from "../src/editor/projection";

const sourcePath = "Station/Panel/Screens/Motors.screen.hmi.yml";
const source = `#Version: 2.0
Screens:
  Motors:
    ObjectType: HmiScreen
    Width: 320
    Height: 240
`;

function entry(path: string, body = source): BundleEntry {
  return { path, read: () => Promise.resolve(body) };
}

const expected = entry(`source/${sourcePath}`);
const bundle = { screens: [projectVciScreen({ sourcePath, source })], entries: new Map([[expected.path, expected]]) };

describe("browser comparison with a fresh export folder", () => {
  it("compares the selected screen in its exact device directory", async () => {
    const sameNameElsewhere = entry("fresh/Station/Another/Screens/Motors.screen.hmi.yml", source.replace("320", "900"));
    const actual = entry(`fresh/${sourcePath}`);
    await expect(compareProjectScreen(bundle, sourcePath, [sameNameElsewhere, actual])).resolves.toMatchObject({ equal: true });
    await expect(compareProjectScreen(bundle, sourcePath, [sameNameElsewhere])).resolves.toMatchObject({ equal: false });
  });

  it("rejects exports with ambiguous case variants before comparing", async () => {
    await expect(compareProjectScreen(bundle, sourcePath, [entry(`fresh/${sourcePath}`),
      entry(`fresh/${sourcePath.toLowerCase()}`)])).rejects.toThrow(/ambiguous path/u);
  });

  it("reports a casing change and bounds an oversized source before reading", async () => {
    await expect(compareProjectScreen(bundle, sourcePath, [entry(`fresh/${sourcePath.toLowerCase()}`)]))
      .resolves.toMatchObject({ equal: false, differences: [{ code: "screen_path_changed" }] });
    const oversized: BundleEntry = {
      path: `fresh/${sourcePath}`,
      byteLength: () => Promise.resolve(32 * 1024 * 1024 + 1),
      read: () => Promise.reject(new Error("Unexpected oversized file read")),
    };
    await expect(compareProjectScreen(bundle, sourcePath, [oversized])).rejects.toThrow(/exceeds 32 MiB/u);
  });
});

describe("browser global script comparison", () => {
  const metadataPath = "Station/Panel/Scripts/Helpers/Values.hmi.yml";
  const codePath = "Station/Panel/Scripts/Helpers/Values.hmi.js";
  const metadata = `#Version: 2.0
ScriptModules:
  Values:
    ObjectType: HmiScriptModule
    ScriptFile: Values.hmi.js
`;
  const code = "export function read() {\r\n  return 17;\r\n}\r\n";
  const bundle = { entries: new Map([
    [`source/${metadataPath}`, entry(`source/${metadataPath}`, metadata)],
    [`source/${codePath}`, entry(`source/${codePath}`, code)],
  ]) };
  const freshMetadata = entry(`fresh/${metadataPath}`, metadata);

  it("finds retained project scripts and compares the exact device and folder", async () => {
    expect(projectScriptsForComparison(bundle.entries)).toEqual([
      { sourcePath: metadataPath, name: "Values", kind: "script" },
    ]);
    const sameNameElsewhere = entry(`fresh/${codePath.replace("Panel", "Another")}`, code);
    await expect(compareProjectScript(bundle, metadataPath, [freshMetadata, sameNameElsewhere]))
      .resolves.toMatchObject({ equal: false, differences: [{ code: "script_file_missing", path: codePath }] });
  });

  it("allows newlines to normalize and reports the first changed code line", async () => {
    await expect(compareProjectScript(bundle, metadataPath, [freshMetadata,
      entry(`fresh/${codePath}`, code.replaceAll("\r\n", "\n").trimEnd())]))
      .resolves.toMatchObject({ equal: true });
    await expect(compareProjectScript(bundle, metadataPath, [freshMetadata,
      entry(`fresh/${codePath}`, code.replace("17", "23"))]))
      .resolves.toMatchObject({ equal: false, differences: [{
        code: "script_code_changed", message: "The global script code differs starting at line 2.",
        expected: "  return 17;", actual: "  return 23;",
      }] });
  });
});

describe("browser internal tag comparison", () => {
  const projectPath = "Station/Panel/HMI tags/Group/Signals.tagtable.hmi.yml";
  const exportPath = "Station/Panel/HMI tags/Group/Signals.hmi.yml";
  const body = `#Version: 2.0
TagTables:
  Signals:
    ObjectType: TagTable
    SimpleTags:
      Ready:
        ObjectType: HmiSimpleTag
        DataType: Bool
        StartValue: True
      Count:
        ObjectType: HmiSimpleTag
        DataType: DInt
        Comment: Parts counted
      PlcStatus:
        ObjectType: HmiSimpleTag
        DataType: Word
        Connection: PLC
`;
  const retained = entry(`source/${projectPath}`, body);
  const project = { entries: new Map([[retained.path, retained]]) };

  it("uses the related path in the same HMI device and accepts TIA's defaults and Bool spelling", async () => {
    expect(projectTagTablesForComparison(project.entries)).toEqual([
      { kind: "tags", sourcePath: projectPath, name: "Signals" },
    ]);
    const readback = body.replace("StartValue: True", "InitialValue: true")
      .replace("Comment: Parts counted", "InitialValue: 0\n        Comment: Parts counted");
    const sameNameElsewhere = entry(`fresh/${exportPath.replace("Panel", "Another")}`, readback);
    await expect(compareProjectTagTable(project, projectPath, [sameNameElsewhere]))
      .resolves.toMatchObject({ equal: false, differences: [{ code: "tag_table_missing" }] });
    await expect(compareProjectTagTable(project, projectPath, [entry(`fresh/${exportPath}`, readback), sameNameElsewhere]))
      .resolves.toMatchObject({ equal: true });
  });

  it("lists changed values and missing or additional internal rows while ignoring linked rows", async () => {
    const readback = `#Version: 2.0
TagTables:
  Signals:
    ObjectType: TagTable
    SimpleTags:
      Ready:
        ObjectType: HmiSimpleTag
        DataType: Bool
        InitialValue: false
      New:
        ObjectType: HmiSimpleTag
        DataType: Int
`;
    await expect(compareProjectTagTable(project, projectPath, [entry(`fresh/${exportPath}`, readback)]))
      .resolves.toMatchObject({ equal: false, differences: [
        { code: "tag_property_changed", item: "Ready", property: "InitialValue", expected: "True", actual: "false" },
        { code: "tag_missing", item: "Count" },
        { code: "tag_unexpected", item: "New" },
      ] });
  });
});
