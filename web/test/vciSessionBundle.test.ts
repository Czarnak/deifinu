import { describe, expect, it } from "vitest";
import { readBundle } from "../src/bundle";
import { memoryEntries } from "./helpers";

const screenViewPath = "screens/station.json";
const screenSourcePath = "Panel/Screens/Station.screen.hmi.yml";
const bundleSourcePath = `source/${screenSourcePath}`;
const inventoryPath = "reports/inventory.json";

const screen = {
  name: "Station",
  sourcePath: screenSourcePath,
  width: 800,
  height: 480,
  diagnostics: [],
  root: {
    id: "n1",
    name: "Station",
    objectType: "HmiScreen",
    kind: "screen",
    visible: true,
    faceplateType: null,
    properties: { Description: "Example screen" },
    geometry: null,
    children: [
      {
        id: "n2",
        name: "Example object",
        objectType: "HmiRectangle",
        kind: "item",
        visible: true,
        faceplateType: null,
        properties: { Extension: { Field: ["Raw value", null] } },
        geometry: {
          kind: "box",
          x: 10,
          y: 20,
          width: 100,
          height: 50,
          points: null,
        },
        children: [],
      },
    ],
  },
};

const manifest = {
  schemaVersion: "0.2",
  name: "Example session",
  createdAt: "2026-01-31T12:00:00Z",
  source: {
    tiaVersion: "V21.1",
    project: null,
    hmiDevice: "Panel",
    deviceType: null,
  },
  languages: ["en-US"],
  registry: null,
  contents: {
    screens: [screenViewPath],
    sources: [bundleSourcePath],
    inventory: inventoryPath,
    faceplates: [],
    scenarios: [],
  },
};

function sessionFiles(): Record<string, string> {
  return {
    "bundle.json": JSON.stringify(manifest),
    [screenViewPath]: JSON.stringify(screen),
    [bundleSourcePath]: "#Version: 2.0\n#DirectExport\n",
    [inventoryPath]: JSON.stringify({ diagnostics: [] }),
  };
}

describe("graphics bundles", () => {
  const asset = {
    name: "Gate",
    id: 7,
    file: "graphics/Gate.svg",
    format: "svg",
    width: null,
    height: null,
    bytes: 6,
    sha256: "72".repeat(32),
  };
  const indexPath = "graphics/index.json";
  const index = {
    source: { kind: "compiled", device: "I/2", compiledAt: null, tool: "Archived producer" },
    graphics: [asset],
  };
  function graphicsFiles(): Record<string, string> {
    return {
      ...sessionFiles(),
      "bundle.json": JSON.stringify({
        ...manifest,
        schemaVersion: "0.3",
        contents: { ...manifest.contents, graphics: indexPath },
      }),
      [indexPath]: JSON.stringify(index),
      [asset.file]: "<svg/>",
      "graphics/unlisted.svg": "<svg/>",
    };
  }

  it("opens 0.3 screens and retains only listed graphics", async () => {
    const result = await readBundle(memoryEntries(graphicsFiles()));
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.bundle.screens).toEqual([screen]);
    expect(result.bundle.graphics).toEqual(index);
    expect(result.bundle.graphicsDiagnostics).toEqual([]);
    expect(await result.bundle.entries.get(asset.file)?.read()).toBe("<svg/>");
    expect(result.bundle.entries.has("graphics/unlisted.svg")).toBe(false);
  });

  it("keeps the screens available and reports missing graphics", async () => {
    const files = graphicsFiles();
    delete files[asset.file];
    const result = await readBundle(memoryEntries(files));
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.bundle.screens).toEqual([screen]);
    expect(result.bundle.graphics).toEqual(index);
    expect(result.bundle.graphicsDiagnostics).toHaveLength(1);
    expect(result.bundle.graphicsDiagnostics?.[0]?.path).toBe(asset.file);
    expect(result.bundle.graphicsDiagnostics?.[0]?.message).toContain("missing");

    delete files[indexPath];
    const missingIndex = await readBundle(memoryEntries(files));
    expect(missingIndex.ok).toBe(true);
    if (!missingIndex.ok) return;
    expect(missingIndex.bundle.screens).toEqual([screen]);
    expect(missingIndex.bundle.graphics).toBeNull();
    expect(missingIndex.bundle.graphicsDiagnostics).toHaveLength(1);
    expect(missingIndex.bundle.graphicsDiagnostics?.[0]?.path).toBe(indexPath);
    expect(missingIndex.bundle.graphicsDiagnostics?.[0]?.message).toContain("missing");
  });
});

const faceplatePath = "faceplates/Example/1.0.0/definition.json";
const assetPath = "faceplates/Example/1.0.0/assets/Example.svg";
const resourcePath = "source/Panel/HMI tags/Example.hmi.yml";
const textLibraryPath = "source/Panel/Screens/Station.screen.TextLibrary.hmi.yml";
const fontLibraryPath = "source/Panel/Screens/Station.screen.FontLibrary.hmi.yml";
const hash = "ab".repeat(32);
const faceplateReference = {
  type: "Example",
  version: "1.0.0",
  path: faceplatePath,
  containedType: "Example_V_1_0_0",
  contentHash: hash,
  versionGuid: null,
  files: [assetPath],
};
const faceplateDefinition = {
  type: "Example",
  version: "1.0.0",
  compiledName: "Example_V_1_0_0",
  name: "Example",
  width: 100,
  height: 50,
};

function enrichedSessionFiles(
  resolutionPath = faceplatePath,
  contentHash = hash,
): Record<string, string> {
  return {
    ...sessionFiles(),
    "bundle.json": JSON.stringify({
      ...manifest,
      contents: {
        ...manifest.contents,
        faceplates: [faceplateReference],
        resources: [resourcePath],
      },
    }),
    [screenViewPath]: JSON.stringify({
      ...screen,
      root: {
        ...screen.root,
        children: screen.root.children.map((node) => ({
          ...node,
          objectType: "HmiFaceplateContainer",
          faceplateType: faceplateReference.containedType,
          faceplate: { status: "resolved", path: resolutionPath, contentHash },
        })),
      },
    }),
    [faceplatePath]: JSON.stringify(faceplateDefinition),
    [assetPath]: "<svg/>",
    [resourcePath]: "#Version: 2.0",
    [inventoryPath]: JSON.stringify({
      resources: {
        scope: "partial",
        languages: ["en-US"],
        categories: [{
          kind: "tagTables",
          status: "available",
          count: 1,
          files: ["Panel/HMI tags/Example.hmi.yml"],
          detail: null,
        }],
        referenceIssues: [{ kind: "tag", status: "unresolved", reference: "ExampleReference", count: 1 }],
      },
      faceplates: { resolved: 1, missing: 0, conflicts: 0, types: 1, missingGraphics: 0 },
    }),
  };
}

async function expectErrors(files: Record<string, string>): Promise<string[]> {
  const result = await readBundle(memoryEntries(files));
  if (result.ok) throw new Error("expected the session bundle to be rejected");
  return result.errors;
}

describe("VCI session bundles", () => {
  it("opens the screen projection with its source and inventory files", async () => {
    const result = await readBundle(memoryEntries(sessionFiles()));

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.bundle.screens).toEqual([screen]);
  });

  it("resolves a projected handler to the original source in its declared companion", async () => {
    const companion = bundleSourcePath.replace(/\.hmi\.yml$/, ".VirtualEventModule.hmi.js");
    const source = "export function Station_OnLoaded() { return 7; }";
    const result = await readBundle(memoryEntries({
      ...sessionFiles(),
      "bundle.json": JSON.stringify({
        ...manifest,
        contents: { ...manifest.contents, sources: [bundleSourcePath, companion] },
      }),
      [screenViewPath]: JSON.stringify({ ...screen, root: { ...screen.root, properties: { EventHandlers: {
        Loaded: { ObjectType: "HmiScriptEventHandler", Script: "VirtualEventModule.Station_OnLoaded" },
      } } } }),
      [companion]: source,
    }));

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.bundle.scriptCatalog.screens.get(screenSourcePath)?.events).toMatchObject([
      { itemId: "n1", event: "Loaded", source },
    ]);
    expect(result.bundle.scriptCatalog.diagnostics).toEqual([]);
  });

  it.each([
    [bundleSourcePath, "contents.sources[0]"],
    [inventoryPath, "contents.inventory"],
  ])("reports missing file %s against its manifest entry", async (path, entry) => {
    const files = sessionFiles();
    delete files[path];

    expect(await expectErrors(files)).toContain(
      `bundle.json: ${entry}: file "${path}" is listed but missing from the bundle folder`,
    );
  });

  it("reports a malformed projection against the screen view path", async () => {
    const files = sessionFiles();
    files[screenViewPath] = JSON.stringify({ ...screen, width: "wide" });

    expect(await expectErrors(files)).toEqual([
      `${screenViewPath}: width: must be number`,
    ]);
  });

  it("rejects oversized screen JSON before reading a file when its size is known", async () => {
    const entries = memoryEntries(sessionFiles()).map((entry) =>
      entry.path === screenViewPath
        ? {
            ...entry,
            byteLength: () => Promise.resolve(16 * 1024 * 1024 + 1),
            read: () => {
              throw new Error("the oversized file must not be read");
            },
          }
        : entry,
    );

    expect(await readBundle(entries)).toEqual({
      ok: false,
      errors: [`${screenViewPath}: JSON exceeds the 16 MiB file limit`],
    });
  });

  it("rejects a session claiming a different TIA Portal version", async () => {
    const files = sessionFiles();
    files["bundle.json"] = JSON.stringify({
      ...manifest,
      source: { ...manifest.source, tiaVersion: "V21" },
    });

    expect(await expectErrors(files)).toEqual(
      expect.arrayContaining([expect.stringMatching(/bundle\.json: source\.tiaVersion:/)]),
    );
  });

  it("requires the session manifest to list its sources", async () => {
    const files = sessionFiles();
    const invalid = structuredClone(manifest) as {
      contents: Record<string, unknown>;
    };
    delete invalid.contents.sources;
    files["bundle.json"] = JSON.stringify(invalid);

    expect(await expectErrors(files)).toContain(
      'bundle.json: contents: missing required property "sources"',
    );
  });

  it("rejects a screen projection with an escaping source path", async () => {
    const files = sessionFiles();
    files[screenViewPath] = JSON.stringify({
      ...screen,
      sourcePath: "../outside.screen.hmi.yml",
    });

    expect(await expectErrors(files)).toEqual([
      expect.stringMatching(/^screens\/station\.json: sourcePath:/),
    ]);
  });

  it("requires a screen projection's source to be listed in the manifest", async () => {
    const files = sessionFiles();
    files["bundle.json"] = JSON.stringify({
      ...manifest,
      contents: { ...manifest.contents, sources: [] },
    });

    expect(await expectErrors(files)).toContain(
      `${screenViewPath}: sourcePath "${screenSourcePath}" is not listed in contents.sources`,
    );
  });

  it("rejects duplicate object IDs that would make selection ambiguous", async () => {
    const files = sessionFiles();
    files[screenViewPath] = JSON.stringify({
      ...screen,
      root: {
        ...screen.root,
        children: screen.root.children.map((item) => ({
          ...item,
          id: screen.root.id,
        })),
      },
    });

    expect(await expectErrors(files)).toEqual([
      `${screenViewPath}: The screen object tree contains duplicate node IDs.`,
    ]);
  });

  it("opens legacy screens without applying the 0.2 projection schema", async () => {
    const result = await readBundle(
      memoryEntries({
        "bundle.json": JSON.stringify({
          ...manifest,
          schemaVersion: "0.1",
          source: { ...manifest.source, tiaVersion: "V21" },
          contents: { screens: [screenViewPath], faceplates: [], scenarios: [] },
        }),
        [screenViewPath]: "{}",
      }),
    );

    expect(result.ok).toBe(true);
    if (result.ok) expect(result.bundle.screens).toEqual([]);
  });
});

describe("embedded faceplates and resources", () => {
  it("loads faceplate definitions and summarizes inventory while leaving graphics lazy", async () => {
    const entries = memoryEntries(enrichedSessionFiles()).map((entry) =>
      entry.path === assetPath
        ? {
          ...entry,
          read: () => { throw new Error("the graphic must stay lazy"); },
          readBytes: () => Promise.resolve(new Uint8Array([0x89, 0x50, 0x4e, 0x47])),
        }
        : entry,
    );
    entries.push({ path: "other.png", read: () => Promise.resolve("") });
    const result = await readBundle(entries);

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.bundle.faceplates.get(faceplatePath)).toEqual({
      reference: faceplateReference,
      definition: faceplateDefinition,
    });
    expect(result.bundle.inventory).toEqual({
      resources: {
        scope: "partial",
        languages: ["en-US"],
        categories: [{ kind: "tagTables", status: "available", count: 1, detail: null }],
        referenceIssues: 1,
      },
      faceplates: { resolved: 1, missing: 0, conflicts: 0, types: 1, missingGraphics: 0 },
    });
    expect(await result.bundle.entries.get(assetPath)?.readBytes?.())
      .toEqual(new Uint8Array([0x89, 0x50, 0x4e, 0x47]));
    expect(result.bundle.entries.has("other.png")).toBe(false);
  });

  it.each([
    [assetPath, "contents.faceplates[0].files[0]"],
    [resourcePath, "contents.resources[0]"],
  ])("requires listed file %s", async (file, location) => {
    const files = enrichedSessionFiles();
    delete files[file];

    expect(await expectErrors(files)).toContain(
      `bundle.json: ${location}: file "${file}" is listed but missing from the bundle folder`,
    );
  });

  it("rejects a resolved faceplate whose content hash differs from the embedded definition", async () => {
    expect(
      await expectErrors(enrichedSessionFiles(faceplatePath, "cd".repeat(32))),
    ).toContain(`${screenViewPath}: content hash differs for definition "${faceplatePath}"`);
  });

  it("rejects an array instead of a faceplate definition object", async () => {
    const files = enrichedSessionFiles();
    files[faceplatePath] = "[]";

    expect(await expectErrors(files)).toContain(
      `${faceplatePath}: (root): must be object`,
    );
  });

  it("rejects invalid decoded sections before rendering the definition", async () => {
    const files = enrichedSessionFiles();
    files[faceplatePath] = JSON.stringify({
      ...faceplateDefinition,
      interface: {},
      screenItems: [{ properties: [] }],
      localTags: ["Tag"],
    });

    expect(await expectErrors(files)).toEqual(expect.arrayContaining([
      `${faceplatePath}: interface: must be array`,
      `${faceplatePath}: screenItems[0].properties: must be object`,
      `${faceplatePath}: localTags[0]: must be object`,
    ]));
  });

  it("rejects an empty inventory object without a recognized report section", async () => {
    const files = sessionFiles();
    files[inventoryPath] = "{}";

    const errors = await expectErrors(files);
    expect(errors.length).toBeGreaterThan(0);
    expect(errors.every((error) => error.startsWith(`${inventoryPath}: `))).toBe(true);
  });
});

function sourceFiles(): Record<string, string> {
  return {
    ...sessionFiles(),
    "bundle.json": JSON.stringify({
      ...manifest,
      languages: ["en-US", "pl-PL"],
      contents: {
        ...manifest.contents,
        sources: [...manifest.contents.sources, textLibraryPath, fontLibraryPath],
        resources: [resourcePath],
      },
    }),
    [textLibraryPath]: `
TextLibraries:
  TextLibrary:
    Languages: [pl-PL, en-US]
    DefaultLanguage: en-US
    Entries:
      Text_1: { Text: [White 0%, ""] }
      Text_2: { Text: [0xFF000000] }
      Text_3: {}
`,
    [fontLibraryPath]: `
FontDescLibraries:
  FontLibrary:
    Languages: [en-US, pl-PL]
    Entries:
      Font_1:
        FontDescription: ["Siemens Sans, 14, 0, 0, 0, 0", "Siemens Sans, 15, 0, 0, 0, 0"]
`,
    [resourcePath]: `
TagTables:
  Example:
    SimpleTags:
      Hex: { DataType: DWord, InitialValue: 0xFF000000 }
      Float: { DataType: Real, InitialValue: 1.20 }
      Empty: { DataType: String, StartValue: "" }
      Omitted: { DataType: String }
    StructureTags:
      Parent:
        DataType: Struct
        .Bit: { DataType: Bool }
        .Child:
          DataType: Struct
          Members:
            Number: { DataType: Int, InitialValue: 3 }
`,
  };
}

describe("VCI source libraries", () => {
  it("keeps localized text, font, and tag start values in their source forms", async () => {
    const result = await readBundle(memoryEntries(sourceFiles()));
    if (!result.ok) throw new Error(result.errors.join("\n"));

    const libs = result.bundle.screenLibraries.get(screenSourcePath);
    expect(libs?.texts.get("TextLibrary.Text_1")).toEqual({ "pl-PL": "White 0%", "en-US": "" });
    expect(libs?.texts.get("TextLibrary.Text_2")).toEqual({ "pl-PL": "0xFF000000" });
    expect(libs?.texts.has("TextLibrary.Text_3")).toBe(false);
    expect(libs?.fonts.get("FontLibrary.Font_1")?.["pl-PL"]).toBe("Siemens Sans, 15, 0, 0, 0, 0");
    expect(result.bundle.tagTables).toEqual([{
      path: resourcePath,
      name: "Example",
      tags: [
        { name: "Hex", dataType: "DWord", startValue: "0xFF000000", members: [] },
        { name: "Float", dataType: "Real", startValue: "1.20", members: [] },
        { name: "Empty", dataType: "String", startValue: "", members: [] },
        { name: "Omitted", dataType: "String", members: [] },
        { name: "Parent", dataType: "Struct", members: [
          { name: "Bit", dataType: "Bool", members: [] },
          { name: "Child", dataType: "Struct", members: [
            { name: "Number", dataType: "Int", startValue: "3", members: [] },
          ] },
        ] },
      ],
    }]);
  });

  it.each([
    '      Pump: { DataType: Bool }\n      "Pump": { DataType: Int }',
    '      Pump: { DataType: Bool, "Data\\u0054ype": Int }',
    '      Pump: { Members: [ { A: 1, A: 2 } ] }',
    '      Pump: &tag { DataType: Bool }\n      Motor: *tag',
  ])("rejects duplicate keys and aliases before converting nested source maps (%s)", async (tags) => {
    const files = sourceFiles();
    files[resourcePath] = "TagTables:\n  Example:\n    SimpleTags:\n" + tags;
    const result = await readBundle(memoryEntries(files));
    if (!result.ok) throw new Error(result.errors.join("\n"));
    expect(result.bundle.tagTables).toEqual([]);
    expect(result.bundle.sourceDiagnostics).toEqual([
      { path: resourcePath, message: "Could not read YAML from the bundle." },
    ]);
  });

  it("compares decoded source keys case-sensitively and only within their own map", async () => {
    const files = sourceFiles();
    files[resourcePath] = [
      "TagTables:",
      "  Example:",
      "    SimpleTags:",
      "      Pump: { DataType: Bool }",
      "      pump: { DataType: Int }",
      "  Other: { SimpleTags: { Pump: { DataType: Real } } }",
    ].join("\n");
    const result = await readBundle(memoryEntries(files));
    if (!result.ok) throw new Error(result.errors.join("\n"));
    expect(result.bundle.sourceDiagnostics).toEqual([]);
    expect(result.bundle.tagTables.map(table => table.tags.map(tag => tag.name))).toEqual([["Pump", "pump"], ["Pump"]]);
  });

  it("reports oversized and invalid optional source YAML without losing the screen", async () => {
    const files = sourceFiles();
    files[resourcePath] = "TagTables: &all { Demo: *all }";
    const entries = memoryEntries(files).map((entry) => entry.path === textLibraryPath
      ? {
        ...entry,
        byteLength: () => Promise.resolve(16 * 1024 * 1024 + 1),
        read: () => { throw new Error("the oversized file must not be read"); },
      }
      : entry);
    const result = await readBundle(entries);
    if (!result.ok) throw new Error(result.errors.join("\n"));

    expect(result.bundle.screens).toHaveLength(1);
    expect(result.bundle.sourceDiagnostics).toEqual([
      { path: textLibraryPath, message: "YAML exceeds the 16 MiB file limit" },
      { path: resourcePath, message: "Could not read YAML from the bundle." },
    ]);
  });
});
