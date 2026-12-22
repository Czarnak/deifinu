import { describe, expect, it } from "vitest";
import type { OpenedBundle } from "../src/bundle";
import { editGlobalScripts } from "../src/editor/globalScriptEdits";
import { inspectProjectGlobalScripts, planProjectGlobalScriptEdit } from "../src/editor/projectContentEdits";
import { projectEntries } from "../src/editor/projectFiles";
import { projectManifestPath, projectMetadataPath } from "../src/editor/projectScreenLifecycle";
import { projectVciScreen } from "../src/editor/projection";
import { checkScriptBytes, MAX_VCI_SOURCE_BYTES } from "../src/editor/sourceBytes";
import { checkSyntax } from "../src/language/syntax";
import { localScriptSeed } from "../src/scriptEditing/localScriptSeed";
import { initialDraft, type LocalTarget } from "../src/scriptEditing/scriptDrafts";
import { planSubmission, syntaxInput } from "../src/scriptEditing/submission";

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
    screens: [projectVciScreen({ sourcePath, source: screen })],
    scriptCatalog: { screens: new Map([[sourcePath, { events: [], dynamizations: [] }]]) },
  } as unknown as OpenedBundle;
}

describe("retained script limits", () => {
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
