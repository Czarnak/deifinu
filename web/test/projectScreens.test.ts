import { describe, expect, it } from "vitest";
import vectors from "../../tests/fixtures/screen-fingerprints.json";
import type { BundleEntry } from "../src/bundle";
import { entryBytes, planProjectScreenChange, withOriginalEncoding } from "../src/editor/projectScreens";
import type { ProjectChange } from "../src/editor/projectFiles";
import {
  completeProjectScreenChange, prepareProjectScreenChange, screenEventSuffix, screenFontSuffix,
  screenPackageFiles, screenSuffix, screenTextSuffix, screenTriggerSuffix,
} from "../src/editor/projectScreenLifecycle";

const utf8 = new TextEncoder();
const decoder = new TextDecoder();
const original = "PC/Runtime/Screens/Original.screen.hmi.yml";
const companion = "PC/Runtime/Screens/Original.screen.TextLibrary.hmi.yml";
const source = [
  "#Version: 2.0", "Screens:", "  Original:", "    ObjectType: HmiScreen",
  "    Height: 240", "    Width: 320", "    Layers:",
  "      Layer_0:", "        ObjectType: HmiLayerPart", "",
].join("\r\n");
const library = utf8.encode("\uFEFF#Version: 2.0\r\nTextLibraries: {}\r\n");

function entry(path: string, value: string | Uint8Array<ArrayBuffer>): BundleEntry {
  const bytes = typeof value === "string" ? utf8.encode(value) : value;
  return { path, read: () => Promise.resolve(decoder.decode(bytes)), readBytes: () => Promise.resolve(bytes) };
}

function fixture(extra: BundleEntry[] = []): BundleEntry[] {
  const sources = [`source/${original}`, `source/${companion}`, ...extra.map(({ path }) => path)];
  return [
    entry("bundle.json", JSON.stringify({ contents: { screens: ["screens/0001.json"], sources } })),
    entry(".editor/project.json", JSON.stringify({ version: 1, baseline: [{ path: `source/${original}`, hash: "test" }] })),
    entry("screens/0001.json", JSON.stringify({ name: "Original", sourcePath: original, root: { children: [] }, diagnostics: [] })),
    entry(`source/${original}`, "\uFEFF" + source),
    entry(`source/${companion}`, library),
    ...extra,
  ];
}

function apply(entries: BundleEntry[], changes: readonly ProjectChange[]): BundleEntry[] {
  const result = new Map(entries.map((file) => [file.path, file]));
  for (const { path, bytes } of changes) {
    if (bytes === null) result.delete(path);
    else result.set(path, entry(path, bytes));
  }
  return [...result.values()];
}

describe("editable project screen lifecycle", () => {
  it.each(vectors)("preserves the shared screen package bytes for $name", async row => {
    const members = new Map<string, string>();
    for (const [suffix, data] of [[screenSuffix, row.source], [screenTextSuffix, row.text], [screenFontSuffix, row.font],
      [screenEventSuffix, row.event], [screenTriggerSuffix, row.trigger]] as const) {
      if (data !== null) members.set(suffix, data);
    }
    const files = new Map([...members].map(([suffix, data]) => {
      const path = "source/Screens/Demo" + suffix;
      return [path, entry(path, data)] as const;
    }));
    const paths = [...files.keys()];
    const resolved = screenPackageFiles("Screens/Demo.screen.hmi.yml", paths, [], paths);
    expect(resolved.map(file => file.suffix)).toEqual([...members.keys()]);
    for (const { suffix, path } of resolved) {
      const file = files.get(path)!;
      const raw = await entryBytes(file);
      expect(raw).toEqual(utf8.encode(members.get(suffix)));
      expect(withOriginalEncoding(await file.read(), raw)).toEqual(raw);
    }
  });

  it("rejects a copy one pixel beyond the workspace before planning any screen or companion output", () => {
    const sources = [`source/${original}`, `source/${companion}`];
    const inventory = {
      screens: [{ name: "Original", sourcePath: original, viewPath: "screens/0001.json" }],
      sources, resources: [], baseline: sources, drafts: [], occupied: sources,
    };
    const command = { op: "copyScreen", screen: original, name: "Copy" } as const;
    const prepared = prepareProjectScreenChange(inventory, command);
    const copy = (left: number) => completeProjectScreenChange(inventory, command, prepared, {
      [`source/${original}`]: source + [
        "        Items:", "          Spare:", "            ObjectType: HmiRectangle",
        `            Left: ${left}`, "            Top: 10", "            Width: 20", "            Height: 20", "",
      ].join("\r\n"),
      [`source/${companion}`]: decoder.decode(library),
    });

    expect(copy(620).edits).toHaveLength(2);
    const refused = copy(621);
    expect(refused.diagnostics).toContainEqual(expect.objectContaining({ severity: "error", screen: "Copy" }));
    expect(refused.edits).toEqual([]);
    expect(refused.sources).toEqual(sources);
    expect(refused.views).toEqual(["screens/0001.json"]);
    expect(refused.drafts).toEqual([]);
  });

  it("reserves the destination package before creating, copying or renaming", async () => {
    const files = fixture([entry("source/PC/Runtime/Screens/Other.screen.Extra.hmi.yml", "external")]);
    const copy = await planProjectScreenChange(files, { op: "copyScreen", screen: "Original", name: "Draft" });
    const draft = apply(files, copy.changes);
    for (const command of [
      { op: "copyScreen", screen: "Original", name: "Other" },
      { op: "createScreen", name: "Other", width: 320, height: 240 },
      { op: "renameScreen", screen: "Draft", name: "Other" },
    ] as const) {
      await expect(planProjectScreenChange(draft, command)).rejects.toMatchObject({ code: "screen_path_exists" });
    }
  });

  it("does not mistake similarly named directories for companions", async () => {
    const files = fixture(["Original", "Copy"].map((stem) =>
      entry(`source/PC/Runtime/Screens/${stem}.screen.parts/Child.screen.hmi.yml`, "child")));
    const copy = await planProjectScreenChange(files, { op: "copyScreen", screen: "Original", name: "Copy" });
    expect(copy.sourcePath).toBe("PC/Runtime/Screens/Copy.screen.hmi.yml");
  });

  it("refuses ambiguous aliases and unknown or shared files", async () => {
    const command = { op: "copyScreen", screen: original, name: "Copy" } as const;
    for (const extra of [entry("source/" + companion.toLowerCase(), ""), entry("source/" + original + ".bak", "")]) {
      await expect(planProjectScreenChange(fixture([extra]), command))
        .rejects.toMatchObject({ code: "unsupported_screen_companion" });
    }
    const entries = fixture();
    const manifest = JSON.parse(await entries[0]!.read()) as { contents: { resources: string[] } };
    manifest.contents.resources = ["source/" + companion];
    entries[0] = entry("bundle.json", JSON.stringify(manifest));
    await expect(planProjectScreenChange(entries, command)).rejects.toMatchObject({ code: "unsupported_screen_companion" });
  });

  it("copies exact companion bytes and retains view allocation through a rename and delete", async () => {
    const files = fixture();
    const copy = await planProjectScreenChange(files, { op: "copyScreen", screen: original, name: "Copy" });
    expect(copy.viewPath).toBe("screens/0002.json");
    const projectSource = "source/PC/Runtime/Screens/";
    expect(copy.changes.find(({ path }) => path === projectSource + "Copy.screen.TextLibrary.hmi.yml")?.bytes)
      .toEqual(library);
    const copiedSource = copy.changes.find(({ path }) => path === projectSource + "Copy.screen.hmi.yml")?.bytes;
    if (!copiedSource) throw new Error("Missing copied screen source.");
    expect(Array.from(copiedSource.slice(0, 3))).toEqual([0xef, 0xbb, 0xbf]);
    expect(decoder.decode(copiedSource)).toContain("  Copy:\r\n");

    const copied = apply(files, copy.changes);
    const rename = await planProjectScreenChange(copied, { op: "renameScreen", screen: "Copy", name: "Draft" });
    expect(rename.viewPath).toBe(copy.viewPath);
    expect(rename.changes.find(({ path }) => path === projectSource + "Copy.screen.hmi.yml")).toMatchObject({ bytes: null });
    const removal = await planProjectScreenChange(apply(copied, rename.changes), { op: "deleteScreen", screen: "Draft" });
    expect(removal.viewPath).toBeNull();
    expect(removal.changes).toContainEqual({ path: "screens/0002.json", bytes: null });
    expect(removal.changes).not.toContainEqual({ path: `source/${original}`, bytes: null });
  });

  it("protects the captured screen and screens referenced from same-device scripts", async () => {
    const files = fixture([entry("source/PC/Runtime/Scripts/Main.hmi.js", 'const target = "Draft";')]);
    await expect(planProjectScreenChange(files, { op: "deleteScreen", screen: "Original" }))
      .rejects.toMatchObject({ code: "protected_screen" });
    const create = await planProjectScreenChange(files, { op: "createScreen", name: "Draft", width: 640, height: 480 });
    await expect(planProjectScreenChange(apply(files, create.changes), { op: "renameScreen", screen: "Draft", name: "New" }))
      .rejects.toMatchObject({ code: "screen_referenced" });
  });
});
