import vectors from "../../tests/fixtures/screen-fingerprints.json";
import { describe, expect, it } from "vitest";
import { readBundle } from "../src/bundle";
import {
  invertProjectChanges, mergeProjectChanges, projectEntries, type ProjectChange, type ProjectSnapshot,
} from "../src/editor/projectFiles";
import { planLiveProjectEdit } from "../src/editor/projectLiveEdits";
import { planProjectScreenEdits } from "../src/editor/projectScreenEdits";
import type { ScreenView } from "../src/generated/types";
import { screenEventSuffix, screenFontSuffix, screenSuffix, screenTextSuffix, screenTriggerSuffix } from "../src/editor/projectScreenLifecycle";
import { screenFingerprint } from "../src/editor/projectScreens";
import { createBrowserProject } from "../src/editor/projectStorage";

const screen = "Demo";
const screenPath = "source/Screens/Demo.screen.hmi.yml";
const textPath = "source/Screens/Demo.screen.TextLibrary.hmi.yml";
const eventPath = "source/Screens/Demo.screen.VirtualEventModule.hmi.js";
const triggerPath = "source/Screens/Demo.screen.VirtualTriggerModule.hmi.js";
const fontPath = "source/Screens/Demo.screen.FontLibrary.hmi.yml";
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

it.each(vectors)("matches the shared screen fingerprint for $name", async (row) => {
  const members = new Map<string, Uint8Array<ArrayBuffer>>();
  for (const [suffix, data] of [[screenSuffix, row.source], [screenTextSuffix, row.text], [screenFontSuffix, row.font],
    [screenEventSuffix, row.event], [screenTriggerSuffix, row.trigger]] as const) {
    if (data !== null) members.set(suffix, new TextEncoder().encode(data));
  }
  expect(await screenFingerprint(members)).toBe(row.hash);
});

describe("live CLI batches", () => {
  it("uses a single byte snapshot for validation, copying and reporting", async () => {
    const snapshot = await createBrowserProject("Live");
    const created = await plan(snapshot, [], { operations: [createScreen] });
    const bytes = file(created.edits, screenPath);
    let reads = 0;
    const saved = { ...snapshot, files: [...snapshot.files, {
      path: screenPath, version: "original", readBytes: () => {
        if (++reads !== 1) throw new Error("Repeated source read");
        return Promise.resolve(bytes);
      },
    }] };
    const copied = await plan(saved, created.edits.filter(({ path }) => path !== screenPath), {
      expectHash: created.hash, operations: [{ op: "copyScreen", screen, name: "Other" }],
    });
    expect(copied.diagnostics).toEqual([]);
    expect(reads).toBe(1);
    expect(new TextDecoder().decode(file(copied.edits, "source/Screens/Other.screen.hmi.yml"))).toContain('  "Other":');
  });

  it.each([triggerPath, fontPath])("rejects a stale hash before deleting a draft after changing %s", async (path) => {
    const snapshot = await createBrowserProject("Live");
    const created = await plan(snapshot, [], { operations: [createScreen] });
    const manifest = JSON.parse(new TextDecoder().decode(file(created.edits, "bundle.json"))) as { contents: { sources: string[] } };
    manifest.contents.sources.push(path);
    const pending = [...created.edits, { path: "bundle.json", bytes: new TextEncoder().encode(JSON.stringify(manifest)) },
      { path, bytes: new TextEncoder().encode(path === triggerPath ? "// changed\r\n" : "FontLibraries: {}\n") }];
    const stale = await plan(snapshot, pending, { expectHash: created.hash, operations: [{ op: "deleteScreen", screen }] });
    expect(stale).toMatchObject({ edits: [], diagnostics: [{ code: "stale_hash" }] });
    expect(await plan(snapshot, pending, { screen, expectHash: null, operations: [] }))
      .toMatchObject({ edits: [], diagnostics: [{ code: "invalid_batch" }] });
    const refreshed = await plan(snapshot, pending, { screen, operations: [] });
    expect(refreshed).toMatchObject({ edits: [], diagnostics: [], hash: stale.hash });
    const reconsidered = await plan(snapshot, pending, { screen, expectHash: refreshed.hash, operations: [addButton] });
    expect(reconsidered.diagnostics).toEqual([]);
    expect(reconsidered.edits.map((edit) => edit.path)).toContain(screenPath);
    const invalid = await plan(snapshot, [...pending, { path, bytes: Uint8Array.of(0xff) }], { screen, operations: [] });
    expect(invalid).toMatchObject({ edits: [], diagnostics: [{ code: "invalid_encoding" }] });
  });

  it("treats a create operation as having no previous hash", async () => {
    const snapshot = await createBrowserProject("Live");
    const result = await plan(snapshot, [], { expectHash: "0".repeat(64), operations: [createScreen] });
    expect(result).toMatchObject({ edits: [], hash: null, diagnostics: [{ code: "stale_hash" }] });
  });

  it("edits the open draft and checks the same raw screen-package fingerprint as the CLI", async () => {
    const snapshot = await createBrowserProject("Live");
    const created = await plan(snapshot, [], { operations: [createScreen] });
    expect(created).toMatchObject({ diagnostics: [], data: { sourcePath: "Screens/Demo.screen.hmi.yml" } });
    const startHash = await screenFingerprint(new Map([[screenSuffix, file(created.edits, screenPath)]]));
    expect(created.hash).toBe(startHash);

    const changed = await plan(snapshot, created.edits, { screen: screenPath, expectHash: startHash.toUpperCase(), operations: [
      addButton, { op: "setItemTexts", item: "Start", values: { "en-US": "Go" } },
      { op: "setEvent", item: "Start", event: "Tapped", action: { kind: "script", script: "return;" } },
    ] });
    expect(changed).toMatchObject({ diagnostics: [], data: { requiresScreenReplacement: false } });
    const finalHash = await screenFingerprint(new Map([
      [screenSuffix, file(changed.edits, screenPath)], [screenTextSuffix, file(changed.edits, textPath)],
      [screenEventSuffix, file(changed.edits, eventPath)],
    ]));
    expect(changed.hash).toBe(finalHash);
    const pending = [...created.edits, ...changed.edits];
    const stale = await plan(snapshot, pending, { screen, expectHash: startHash, operations: [{ op: "deleteItem", item: "Start" }] });
    expect(stale).toMatchObject({ edits: [], hash: finalHash, diagnostics: [{ code: "stale_hash" }] });
    expect(await plan(snapshot, pending, { screen, expectHash: finalHash, operations: [] }))
      .toMatchObject({ edits: [], hash: finalHash, diagnostics: [] });
  });

  it("uses the current trigger in live and browser edits and publishes no partial mixed batch", async () => {
    const snapshot = await createBrowserProject("Live");
    const created = await plan(snapshot, [], { operations: [createScreen] });
    const items = await plan(snapshot, created.edits, { screen, operations: [
      addButton, { op: "addItem", type: "HmiRectangle", name: "Reader", layer: "Layer_0" },
    ] });
    expect(items.diagnostics).toEqual([]);
    const base = [...created.edits, ...items.edits];
    const trigger = { op: "setPropertyScript", item: "Reader", property: "BackColor",
      script: 'return Screen.Items("Start").BackColor;' } as const;
    const drop = { op: "deleteItem", item: "Start" } as const;
    const failed = await plan(snapshot, base, { screen, operations: [
      { op: "createTagTable", path: table }, trigger, drop,
    ] });
    expect(failed).toMatchObject({ edits: [], hash: items.hash, diagnostics: [{ code: "item_reference_found" }] });
    const bound = await plan(snapshot, base, { screen, operations: [trigger] });
    expect(bound.diagnostics).toEqual([]);
    const pending = [...base, ...bound.edits];
    const before = structuredClone(pending);
    const rejected = await plan(snapshot, pending, { screen, expectHash: bound.hash, operations: [drop] });
    expect(rejected).toMatchObject({ edits: [], hash: bound.hash, diagnostics: [{ code: "item_reference_found" }] });
    const entries = projectEntries(snapshot, pending);
    const opened = await readBundle(entries);
    if (!opened.ok) throw new Error(opened.errors.join("\n"));
    const path = bound.selected!;
    const view = JSON.parse(new TextDecoder().decode(file(bound.edits, path))) as ScreenView;
    await expect(planProjectScreenEdits(entries, view, path, [drop], opened.bundle))
      .rejects.toThrow(/VirtualTriggerModule\.Deifinu_BackColor_Trigger_1/u);
    expect(pending).toEqual(before);
    const allowed = await plan(snapshot, pending, { screen, operations: [
      { op: "renameItem", item: "Reader", name: "Indicator" },
    ] });
    expect(allowed.diagnostics).toEqual([]);
    expect(await plan(snapshot, [...pending, ...allowed.edits], { screen, operations: [] }))
      .toMatchObject({ edits: [], hash: allowed.hash, diagnostics: [] });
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
    expect(await plan(snapshot, [...created.edits, ...mixed.edits], { screen, operations: [] }))
      .toMatchObject({ edits: [], hash: mixed.hash, diagnostics: [] });
    const failed = await plan(snapshot, created.edits, { screen, operations: [
      ...operations, { op: "bindTag", item: "Start", property: "Enabled", tag: "Missing" },
    ] });
    expect(failed).toMatchObject({ edits: [], diagnostics: [{ code: "tag_not_found", value: "Missing" }] });
  });

  it("keeps a draft reversible through a refused batch, a rename and a deletion", async () => {
    const snapshot = await createBrowserProject("Live");
    let pending: ProjectChange[] = [];
    const undo: ProjectChange[][] = [];
    const bytes = () => structuredClone(new Map(pending.map(({ path, bytes }) => [path, bytes])));
    const states = [bytes()];
    const batches = [
      { operations: [createScreen] },
      { screen, operations: [addButton, { op: "setItemTexts", item: "Start", values: { "pl-PL": "Włącz" } }] },
      { operations: [{ op: "renameScreen", screen, name: "Kopia" }] },
      { operations: [{ op: "deleteScreen", screen: "Kopia" }] },
    ];
    for (const [index, batch] of batches.entries()) {
      const step = await plan(snapshot, pending, batch);
      expect(step.diagnostics, `prefix ${index + 1}`).toEqual([]);
      expect(step.edits.length).toBeGreaterThan(0);
      undo.push(await invertProjectChanges(snapshot, pending, step.edits));
      pending = await mergeProjectChanges(snapshot, pending, step.edits);
      states.push(bytes());
      const refused = await plan(snapshot, pending, { operations: [
        { op: "createScreen", name: "Invalid", width: 0, height: 1 },
      ] });
      expect(refused).toMatchObject({ edits: [], diagnostics: [{ code: "invalid_screen_size" }] });
      expect(bytes()).toEqual(states.at(-1));
    }
    while (undo.length) {
      pending = await mergeProjectChanges(snapshot, pending, undo.pop()!);
      expect(bytes(), `undo to prefix ${undo.length}`).toEqual(states[undo.length]);
      expect((await readBundle(projectEntries(snapshot, pending))).ok).toBe(true);
    }
  });

  it("accepts one lifecycle command and exposes the final source path and hash", async () => {
    const snapshot = await createBrowserProject("Live");
    const created = await plan(snapshot, [], { operations: [createScreen] });
    expect(await plan(snapshot, created.edits, { operations: [createScreen, { op: "deleteScreen", screen }] }))
      .toMatchObject({ edits: [], diagnostics: [{ code: "invalid_batch" }] });
    const renamed = await plan(snapshot, created.edits, { expectHash: created.hash,
      operations: [{ op: "renameScreen", screen: screenPath, name: "Renamed" }] });
    expect(renamed).toMatchObject({ selected: created.selected, diagnostics: [], data: { sourcePath: "Screens/Renamed.screen.hmi.yml" } });
    expect(renamed.hash).toBe(await screenFingerprint(new Map([
      [screenSuffix, file(renamed.edits, "source/Screens/Renamed.screen.hmi.yml")],
    ])));
    const removed = await plan(snapshot, [...created.edits, ...renamed.edits], {
      expectHash: renamed.hash, operations: [{ op: "deleteScreen", screen: "Renamed" }],
    });
    expect(removed).toMatchObject({ selected: null, hash: null, diagnostics: [] });
  });
});
