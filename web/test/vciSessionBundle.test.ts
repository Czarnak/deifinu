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
