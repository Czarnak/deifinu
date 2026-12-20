import { describe, expect, it } from "vitest";
import type { BundleEntry } from "../src/bundle";
import { compareProjectScreen } from "../src/editor/projectImportComparison";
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
