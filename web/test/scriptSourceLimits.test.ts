import { describe, expect, it } from "vitest";
import type { BundleEntry, OpenedBundle } from "../src/bundle";
import { editGlobalScripts } from "../src/editor/globalScriptEdits";
import { inspectProjectGlobalScripts, planProjectGlobalScriptEdit } from "../src/editor/projectContentEdits";
import { projectEntries } from "../src/editor/projectFiles";
import { projectManifestPath, projectMetadataPath } from "../src/editor/projectScreenLifecycle";
import { projectVciScreen } from "../src/editor/projection";
import { checkScriptBytes, MAX_VCI_SOURCE_BYTES } from "../src/editor/sourceBytes";
import type { Bundle, ScreenView } from "../src/generated/types";
import { checkSyntax } from "../src/language/syntax";
import { localScriptSeed } from "../src/scriptEditing/localScriptSeed";
import { initialDraft, ScriptDraftBook, type LocalTarget } from "../src/scriptEditing/scriptDrafts";
import { planSubmission, syntaxInput } from "../src/scriptEditing/submission";
import { readScriptCatalog } from "../src/scripts/scriptCatalog";

const sourcePath = "Panel/Screens/Pump.screen.hmi.yml";
const companion = "source/Panel/Screens/Pump.screen.VirtualEventModule.hmi.js";
const screen = [
  "#Version: 2.0", "Screens:", "  Pump:", "    ObjectType: HmiScreen", "    Height: 100", "    Width: 100",
  "    Layers:", "      Layer_0:", "        ObjectType: HmiLayerPart", "        Items:",
  "          Target:", "            ObjectType: HmiRectangle", "            Height: 20", "            Width: 20", "",
].join("\r\n");
const target: LocalTarget = { sourcePath, kind: "event", binding: "Tapped", layer: "Layer_0", item: "Target" };
const snapshot = { name: "Lab", recoveryKey: "retained-paths", files: [] };
const encode = (text: string) => new TextEncoder().encode(text);

function local(retained?: Uint8Array<ArrayBuffer>) {
  const entries = projectEntries(snapshot, [{ path: "source/" + sourcePath, bytes: encode(screen) },
    ...(retained ? [{ path: companion, bytes: retained }] : [])]);
  return {
    entries: new Map(entries.map(entry => [entry.path, entry])),
    manifest: { contents: { screens: ["views/001.json"], sources: entries.map(entry => entry.path) } },
    screens: [projectVciScreen({ sourcePath, source: screen })], tagTables: [], faceplates: new Map(),
    scriptCatalog: { screens: new Map([[sourcePath, { events: [], dynamizations: [] }]]) },
  } as unknown as OpenedBundle;
}

describe("retained script limits", () => {
  it.each(["file", "bundle"])("rejects a preview that omits the submitted handler at the %s limit", async limit => {
    const before = local();
    const changes = [
      { path: "source/" + sourcePath, bytes: encode(screen) },
      { path: projectManifestPath, bytes: encode(JSON.stringify(before.manifest)) },
    ];
    const book = new ScriptDraftBook();
    const seed = book.open(localScriptSeed(before, target)!);
    const imports = [{ alias: "motor", module: "Motor" }];
    book.change(seed.id, { text: "motor.run();", imports });
    const submitted = book.get(seed.id)!;
    const plan = await planSubmission({ snapshot, changes }, before, submitted);
    const entries = new Map(projectEntries(snapshot, [...changes, ...plan.changes]).map(entry => [entry.path, entry]));
    const manifest = JSON.parse(await entries.get(projectManifestPath)!.read()) as Bundle;
    const view = JSON.parse(await entries.get("views/001.json")!.read()) as ScreenView;
    async function candidate(files: Map<string, BundleEntry>, screens: ScreenView[], manifest: Bundle) {
      return { ...before, entries: files, manifest, screens,
        scriptCatalog: await readScriptCatalog(manifest, screens, new Map(), files) };
    }
    const valid = await candidate(entries, [view], manifest);
    expect(() => plan.validatePreview!(valid)).not.toThrow();

    const files = new Map(entries);
    const screens = [view];
    const size = 16 * 1024 * 1024;
    const sources = [...manifest.contents.sources!];
    if (limit === "file") {
      files.set(companion, { ...files.get(companion)!, byteLength: () => Promise.resolve(size + 1) });
    } else {
      const padding = "/*" + " ".repeat(size - 4) + "*/";
      for (let i = 0; i < 4; i++) {
        const path = companion.replace("Pump", "Other" + i);
        sources.push(path);
        files.set(path, { path, read: () => Promise.resolve(padding) });
        screens.unshift({ ...before.screens[0]!, sourcePath: sourcePath.replace("Pump", "Other" + i) });
      }
    }
    const rejected = await candidate(files, screens, { ...manifest, contents: { ...manifest.contents, sources } });
    expect(rejected.scriptCatalog.modules.has(companion)).toBe(false);
    expect(() => plan.validatePreview!(rejected)).toThrow("draft is intact");
    expect(() => plan.published(rejected)).toThrow("draft is intact");
    expect(book.get(seed.id)).toMatchObject({ dirty: true, readOnly: false, text: "motor.run();", imports });
  }, 20000);

  it("distinguishes a new companion from an omitted or unreadable one and blocks a blank replacement", async () => {
    const seed = localScriptSeed(local(), target)!;
    expect(seed.readOnly).toBe(false);
    const draft = { ...initialDraft(seed), text: "return 2;" };
    const omitted = local(encode("\uFEFFconst helper = 1;\r\n"));
    expect(localScriptSeed(omitted, target)?.readOnly).toBe(true);
    const input = await syntaxInput(omitted, draft);
    expect(input).toMatchObject({ yaml: screen, retained: "const helper = 1;\r\n", bom: true });
    expect(checkSyntax(input).document?.source).toContain("const helper = 1;");
    await expect(planSubmission({ snapshot, changes: [] }, omitted, draft)).rejects.toThrow("unavailable");
    await expect(planSubmission({ snapshot, changes: [] }, omitted, draft,
      { op: "setEvent", layer: target.layer, item: target.item, event: target.binding, action: null }))
      .rejects.toThrow("unavailable");
    const unreadable = local(Uint8Array.from([0xff, 0xff]));
    expect(localScriptSeed(unreadable, target)?.readOnly).toBe(true);
    expect((await syntaxInput(unreadable, draft)).unavailable).toContain(sourcePath);
  });

  it("never substitutes a blank global module and leaves unrelated edits available", async () => {
    const root = "source/Panel/Scripts/";
    const files = ["Ready", "Broken"].flatMap(name => [
      { path: root + name + ".hmi.yml", bytes: encode(`ScriptModules:\n  ${name}:\n    ObjectType: HmiScriptModule\n    ScriptFile: ${name}.hmi.js\n`) },
      { path: root + name + ".hmi.js", bytes: name === "Broken" ? Uint8Array.from([0xff]) : encode("export const n = 0;") },
    ]);
    const entries = projectEntries(snapshot, [
      ...files, { path: projectMetadataPath, bytes: encode(JSON.stringify({ baseline: [] })) },
      { path: projectManifestPath, bytes: encode(JSON.stringify({ contents: { resources: files.map(f => f.path) } })) },
    ]);
    const inventory = await inspectProjectGlobalScripts(entries);
    expect(inventory.unavailable).toEqual([root + "Broken.hmi.js"]);
    expect(inventory.scripts.map(script => script.name)).toEqual(["Ready"]);
    const set = { op: "setGlobalScript" as const, path: root + "Ready.hmi.yml", source: "export const n = 1;" };
    expect((await planProjectGlobalScriptEdit(entries, set)).diagnostics).toEqual([]);
    await expect(planProjectGlobalScriptEdit(entries, { ...set, path: root + "Broken.hmi.yml" })).rejects.toThrow();
  });

  it("counts multibyte characters, the BOM and generated separators in the final UTF-8 limit", () => {
    const atLimit = "/*" + " ".repeat(MAX_VCI_SOURCE_BYTES - 8) + "🟢*/";
    expect(() => checkScriptBytes(atLimit)).not.toThrow();
    expect(() => checkScriptBytes(atLimit, true)).toThrow("32 MiB");
    const result = editGlobalScripts({ files: {}, baseline: [], operations: [
      { op: "createGlobalScript", directory: "source/Panel/Scripts", name: "NearLimit", source: atLimit },
    ] });
    expect(result.changes).toEqual({});
    expect(result.diagnostics[0]?.message).toContain("32 MiB");
  }, 20000);
});
