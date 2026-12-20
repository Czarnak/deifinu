import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { readBundle } from "../src/bundle";
import { projectEntries, type ProjectChange, type ProjectSnapshot } from "../src/editor/projectFiles";
import { planLiveProjectEdit } from "../src/editor/projectLiveEdits";
import { createBrowserProject } from "../src/editor/projectStorage";

const screen = "Demo";
const screenPath = "source/Screens/Demo.screen.hmi.yml";
const textPath = "source/Screens/Demo.screen.TextLibrary.hmi.yml";
const eventPath = "source/Screens/Demo.screen.VirtualEventModule.hmi.js";
const table = "source/HMI tags/TestTags.hmi.yml";
const createScreen = { op: "createScreen", name: screen, width: 640, height: 480 };
const addButton = { op: "addItem", name: "Start", type: "HmiButton", layer: "Layer_0" };

async function plan(snapshot: ProjectSnapshot, pending: readonly ProjectChange[], batch: unknown) {
  const opened = await readBundle(projectEntries(snapshot, pending));
  if (!opened.ok) throw new Error(opened.errors.join("\n"));
  return planLiveProjectEdit(snapshot, pending, opened.bundle, batch);
}

function file(edits: readonly ProjectChange[], path: string): Uint8Array<ArrayBuffer> {
  const bytes = edits.find((entry) => entry.path === path)?.bytes;
  if (!bytes) throw new Error(`Missing the planned '${path}' file.`);
  return bytes;
}

function digest(bytes: Uint8Array<ArrayBuffer> | Buffer): Buffer {
  return createHash("sha256").update(bytes).digest();
}

describe("live CLI batches", () => {
  it("edits the open draft and checks the same raw screen-package fingerprint as the CLI", async () => {
    const snapshot = await createBrowserProject("Live");
    const created = await plan(snapshot, [], { operations: [createScreen] });
    expect(created).toMatchObject({ diagnostics: [], data: { sourcePath: "Screens/Demo.screen.hmi.yml" } });
    const startHash = digest(file(created.edits, screenPath)).toString("hex");
    expect(created.hash).toBe(startHash);

    const changed = await plan(snapshot, created.edits, { screen: screenPath, expectHash: startHash.toUpperCase(), operations: [
      addButton, { op: "setItemTexts", item: "Start", values: { "en-US": "Go" } },
      { op: "setEvent", item: "Start", event: "Tapped", action: { kind: "script", script: "return;" } },
    ] });
    expect(changed).toMatchObject({ diagnostics: [], data: { requiresScreenReplacement: false } });
    const withText = digest(Buffer.concat([digest(file(changed.edits, screenPath)), digest(file(changed.edits, textPath))]));
    const finalHash = digest(Buffer.concat([withText, Buffer.from([0x45]), digest(file(changed.edits, eventPath))])).toString("hex");
    expect(changed.hash).toBe(finalHash);
    const pending = [...created.edits, ...changed.edits];
    const stale = await plan(snapshot, pending, { screen, expectHash: startHash, operations: [{ op: "deleteItem", item: "Start" }] });
    expect(stale).toMatchObject({ edits: [], hash: finalHash, diagnostics: [{ code: "stale_hash" }] });
    expect(await plan(snapshot, pending, { screen, expectHash: finalHash, operations: [] }))
      .toMatchObject({ edits: [], hash: finalHash, diagnostics: [] });
  });

  it("stages new scripts and tags with screen edits, and rejects an invalid mixed batch atomically", async () => {
    const snapshot = await createBrowserProject("Live");
    const created = await plan(snapshot, [], { operations: [createScreen] });
    const operations = [
      { op: "createTagTable", path: table }, { op: "upsertInternalTags", path: table, rows: [{ name: "Ready", dataType: "Bool" }] },
      { op: "createGlobalScript", directory: "source/Scripts", name: "Logic", source: "export function start() {}" },
      addButton, { op: "setItemBinding", item: "Start", property: "Enabled", binding: { kind: "tag", tag: "Ready" } },
      { op: "setEvent", item: "Start", event: "Tapped", action: {
        kind: "script", script: "logic.start();", imports: [{ module: "Logic", alias: "logic" }],
      } },
      { op: "renameGlobalScript", path: "source/Scripts/Logic.hmi.yml", name: "RenamedLogic" },
    ];
    const mixed = await plan(snapshot, created.edits, { screen, operations });
    expect(mixed.diagnostics).toEqual([]);
    expect(mixed.edits.map(({ path }) => path)).toEqual(expect.arrayContaining([
      table, screenPath, eventPath, "source/Scripts/RenamedLogic.hmi.js", "source/Scripts/RenamedLogic.hmi.yml", "bundle.json",
    ]));
    expect(new TextDecoder().decode(file(mixed.edits, eventPath))).toContain('import * as logic from "RenamedLogic";');
    const failed = await plan(snapshot, created.edits, { screen, operations: [
      ...operations, { op: "bindTag", item: "Start", property: "Enabled", tag: "Missing" },
    ] });
    expect(failed).toMatchObject({ edits: [], diagnostics: [{ code: "tag_not_found", value: "Missing" }] });
  });

  it("accepts one lifecycle command and exposes the final source path and hash", async () => {
    const snapshot = await createBrowserProject("Live");
    const created = await plan(snapshot, [], { operations: [createScreen] });
    expect(await plan(snapshot, created.edits, { operations: [createScreen, { op: "deleteScreen", screen }] }))
      .toMatchObject({ edits: [], diagnostics: [{ code: "invalid_batch" }] });
    const renamed = await plan(snapshot, created.edits, { expectHash: created.hash,
      operations: [{ op: "renameScreen", screen: screenPath, name: "Renamed" }] });
    expect(renamed).toMatchObject({ selected: created.selected, diagnostics: [], data: { sourcePath: "Screens/Renamed.screen.hmi.yml" } });
    expect(renamed.hash).toBe(digest(file(renamed.edits, "source/Screens/Renamed.screen.hmi.yml")).toString("hex"));
    const removed = await plan(snapshot, [...created.edits, ...renamed.edits], {
      expectHash: renamed.hash, operations: [{ op: "deleteScreen", screen: "Renamed" }],
    });
    expect(removed).toMatchObject({ selected: null, hash: null, diagnostics: [] });
  });
});
