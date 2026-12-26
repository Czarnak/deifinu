import { describe, expect, it } from "vitest";
import { planProjectGlobalScriptEdit, planProjectInternalTagEdit } from "../src/editor/projectContentEdits";
import { memoryEntries } from "./helpers";

const table = "source/PC/Runtime/HMI tags/Test.hmi.yml";
const baseline = `.editor/baseline/${table}`;
const source = [
  "#Version: 2.0", "#DirectExport", "", "TagTables:", "  Test:", "    ObjectType: TagTable", "    SimpleTags:", "      Retained:",
  "        ObjectType: HmiSimpleTag", "        DataType: Bool", "        MaxLength: 1", "",
].join("\n");
const manifest = { contents: { resources: [table], sources: [] } };
const fixture = memoryEntries({
  "bundle.json": JSON.stringify(manifest),
  ".editor/project.json": JSON.stringify({ version: 1, baseline: [{ path: table, hash: "captured" }] }),
  [table]: source,
  [baseline]: source + "        InitialValue: True\n",
});

it("rechecks a pending Create against newly occupied files and incomplete declarations", async () => {
  const directory = "source/A/Scripts";
  const create = { op: "createGlobalScript", directory, name: "Tools", source: "export function run() {}" } as const;
  expect((await planProjectGlobalScriptEdit(fixture, create)).edits).toHaveLength(3);
  for (const [file, text] of [
    ["tools.hmi.YML", "ScriptModules: ["], ["TOOLS.hmi.js", "broken("],
    ["Area/Core.HMI.YML", "ScriptModules:\n  tools: {}"],
  ] as const) {
    const path = directory + "/" + file;
    const occupied = memoryEntries({
      "bundle.json": JSON.stringify({ contents: { resources: [path], sources: [] } }),
      ".editor/project.json": JSON.stringify({ baseline: [] }), [path]: text,
    });
    await expect(planProjectGlobalScriptEdit(occupied, create)).rejects.toThrow("already occupies");
  }
});

describe("project tag table editing", () => {
  it("uses the captured baseline when the working table lacks the existing TIA value", async () => {
    await expect(planProjectInternalTagEdit(fixture, { op: "upsertInternalTags", path: table,
      rows: [{ name: "Retained", initialValue: null }] })).rejects.toThrow("must be cleared in TIA");
    const updated = await planProjectInternalTagEdit(fixture, { op: "upsertInternalTags", path: table,
      rows: [{ name: "Retained", initialValue: "False" }] });
    expect(updated.edits.map(({ path }) => path)).toEqual([table]);
    expect(new TextDecoder().decode(updated.edits[0]?.bytes ?? undefined)).toContain("InitialValue: False");
  });

  it("adds a new tag table and its resource reference in the same project change", async () => {
    const path = "source/PC/Runtime/HMI tags/Group/Draft.hmi.yml";
    const { edits } = await planProjectInternalTagEdit(fixture, { op: "createTagTable", path });
    expect(edits.map((edit) => edit.path)).toEqual([path, "bundle.json"]);
    const decoder = new TextDecoder();
    expect(decoder.decode(edits[0]?.bytes ?? undefined)).toContain("    ObjectType: TagTable");
    expect(JSON.parse(decoder.decode(edits[1]?.bytes ?? undefined))).toEqual({
      contents: { resources: [table, path], sources: [] },
    });
  });
});
