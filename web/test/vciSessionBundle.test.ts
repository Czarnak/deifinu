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

const faceplatePath = "faceplates/Example/1.0.0/definition.json";
const assetPath = "faceplates/Example/1.0.0/assets/Example.svg";
const resourcePath = "source/Panel/HMI tags/Example.hmi.yml";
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
const faceplateDefinition = { name: "Example", width: 100, height: 50 };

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
        referenceIssues: [{ target: "ExampleReference" }],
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
  it("loads faceplate definitions and summarizes inventory without reading resource assets", async () => {
    const entries = memoryEntries(enrichedSessionFiles()).map((entry) =>
      entry.path === assetPath || entry.path === resourcePath
        ? { ...entry, read: () => { throw new Error("assets are file metadata only"); } }
        : entry,
    );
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
      `${faceplatePath}: expected a faceplate definition object`,
    );
  });
});
