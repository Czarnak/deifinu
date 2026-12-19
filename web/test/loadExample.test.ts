import { readFile, readdir } from "node:fs/promises";
import { join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";
import { readBundle } from "../src/bundle";
import { loadExampleEntries, parseExampleFragment } from "../src/examples/loadExample";

it("accepts the registered example route with or without a screen", () => {
  expect(parseExampleFragment("#example=demo")).toEqual({ example: "demo" });
  expect(parseExampleFragment("#example=demo&screen=Dynamics")).toEqual({ example: "demo", screen: "Dynamics" });
  expect(parseExampleFragment("#screen=Tank+%26+Valve%2B&example=demo"))
    .toEqual({ example: "demo", screen: "Tank & Valve+" });
});

it.each([
  "",
  "#",
  "example=demo",
  "#screen=Dynamics",
  "#example=",
  "#example=other",
  "#example=constructor",
  "#example=..%2Fgenerated%2Frender-demo",
  "#example=demo&screen",
  "#example=demo&screen=",
  "#example=demo&screen=+",
  "#example=demo&screen=%",
  "#example=demo&screen=%C3%28",
  "#example=demo&%ZZ=Dynamics",
  "#example=demo&example=demo",
  "#example=demo&screen=Dynamics&%73creen=Overview",
  "#example=demo&file=local",
  "#example=demo&",
])("ignores an invalid example fragment %j", (fragment) => {
  expect(parseExampleFragment(fragment)).toBeUndefined();
});

it("loads the exact render demo files through the normal bundle reader", async () => {
  const directory = fileURLToPath(new URL("../../examples/render-demo.deifinu/", import.meta.url));
  const filenames = (await readdir(directory, { recursive: true, withFileTypes: true }))
    .filter((entry) => entry.isFile())
    .map((entry) => relative(directory, join(entry.parentPath, entry.name)).split(sep).join("/"))
    .sort();
  const entries = await loadExampleEntries();
  expect(entries.map((entry) => entry.path)).toEqual(filenames);
  expect((await loadExampleEntries("demo")).map((entry) => entry.path)).toEqual(filenames);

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
