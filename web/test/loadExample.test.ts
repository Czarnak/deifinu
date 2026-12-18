import { readFile, readdir } from "node:fs/promises";
import { join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";
import { readBundle } from "../src/bundle";
import { loadExampleEntries } from "../src/examples/loadExample";

it("loads the exact render demo files through the normal bundle reader", async () => {
  const directory = fileURLToPath(new URL("../../examples/render-demo.deifinu/", import.meta.url));
  const filenames = (await readdir(directory, { recursive: true, withFileTypes: true }))
    .filter((entry) => entry.isFile())
    .map((entry) => relative(directory, join(entry.parentPath, entry.name)).split(sep).join("/"))
    .sort();
  const entries = await loadExampleEntries();
  expect(entries.map((entry) => entry.path)).toEqual(filenames);

  for (const entry of entries) {
    const original = await readFile(join(directory, entry.path));
    expect(await entry.byteLength?.(), entry.path).toBe(original.byteLength);
    if (!entry.readBytes) throw new Error(`Missing byte reader for ${entry.path}`);
    expect(Buffer.compare(await entry.readBytes(), original), entry.path).toBe(0);
  }

  const result = await readBundle(entries);
  if (!result.ok) throw new Error(result.errors.join("\n"));
  expect(result.bundle.manifest.name).toBe("Mixer cell demo");
  expect(result.bundle.screens.map((screen) => screen.name)).toContain("Dynamics");
  expect(result.bundle.tagTables.flatMap((table) => table.tags.map((tag) => tag.name)))
    .toContain("DemoSpeed");
});
