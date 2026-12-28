import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { expect, it } from "vitest";
import { parse } from "yaml";
import { rules } from "../src/language/rules";
import { compareNativeScenes } from "./nativeScene";
import { catalogueTarget, itemCatalogue } from "../src/editor/catalogue";
import { editScreen, type ScreenEditOperation } from "../src/editor/screenEdits";

it("keeps the native item catalogue in sync with the browser editor", () => {
  const snapshot = new URL("../../rust/src/edits/catalogue.json", import.meta.url);
  const expected = Object.entries(itemCatalogue).map(([type, item]) => ({ type, target: catalogueTarget, ...item }));
  expect(JSON.parse(readFileSync(snapshot, "utf8"))).toStrictEqual(expected);
});

it("keeps the native check profiles, severities and offline help in sync", () => {
  const snapshot = new URL("../../rust/src/desktop/script_edit/rules.json", import.meta.url);
  expect(JSON.parse(readFileSync(snapshot, "utf8"))).toStrictEqual(rules);
});

const executable = process.env.DEIFINU_RUST_CLI;
const source = `#Version: 2.0
Screens:
  Main:
    ObjectType: HmiScreen
    Width: 320
    Height: 240
    Layers:
      Layer_0:
        ObjectType: HmiLayerPart
        Items:
          Panel:
            ObjectType: HmiRectangle
            Left: 12 # retain
            Width: 80
            Height: 32
          Start:
            ObjectType: HmiButton
            Text: TextLibrary.Caption
            Width: 100
            Height: 40
`;
const textLibrary = `#Version: 2.0
TextLibraries:
  TextLibrary:
    Languages: [en-US, pl-PL]
    DefaultLanguage: en-US
    Entries:
      Caption:
        ObjectType: HmiText
        Text: [Start, Uruchom]
`;

const cases: { name: string; operations: ScreenEditOperation[]; error?: string }[] = [
  { name: "relative movement and resizing", operations: [
    { op: "moveItemBy", item: "Panel", dx: -3, dy: 8 },
    { op: "resizeItem", item: "Panel", width: 64, height: 24 },
  ] },
  { name: "a tag binding on a new field", operations: [
    { op: "addItem", type: "HmiIOField", name: "Pressure" },
    { op: "setItemBinding", item: "Pressure", property: "ProcessValue", binding: { kind: "tag", tag: "Pump.Pressure" } },
  ] },
  { name: "localized text and an event companion", operations: [
    { op: "setText", item: "Start", language: "pl-PL", text: "Włącz: pompę" },
    { op: "setEvent", item: "Start", event: "Tapped", action: { kind: "script", script: 'Tags("Run").Write(1);' } },
  ] },
  { name: "rollback on invalid geometry", error: "invalid_geometry", operations: [
    { op: "moveItem", item: "Panel", left: 30 },
    { op: "setProperty", item: "Panel", property: "Width", value: -1 },
  ] },
];

it.skipIf(!executable).each(cases)("matches browser edits for $name", ({ operations, error }) => {
  if (!executable) throw new Error("Set DEIFINU_RUST_CLI to the Rust CLI executable.");
  const batch = { screen: "Main", operations };
  const expected = editScreen({ source, textLibrary, batch });
  const codes = expected.diagnostics.map(({ code }) => code);
  expect(codes).toEqual(error ? [error] : []);

  const cwd = mkdtempSync(join(tmpdir(), "deifinu-native-editor-"));
  const screen = "Main.screen.hmi.yml";
  const texts = "Main.screen.TextLibrary.hmi.yml";
  const output = join(cwd, "edited");
  try {
    writeFileSync(join(cwd, screen), source);
    writeFileSync(join(cwd, texts), textLibrary);
    writeFileSync(join(cwd, "ops.json"), JSON.stringify(batch));
    const cli = spawnSync(resolve(executable), ["edit", "screen-file", screen, "--ops", "ops.json", "--out", output],
      { cwd, encoding: "utf8", timeout: 15_000 });
    if (cli.error) throw cli.error;
    expect(cli.status, cli.stderr || cli.stdout).toBe(error ? 1 : 0);
    const result = JSON.parse(cli.stdout) as { ok: boolean; diagnostics: { code: string }[] };
    expect(result.ok).toBe(!error);
    expect(result.diagnostics.map(({ code }) => code)).toEqual(codes);
    expect(readFileSync(join(cwd, screen), "utf8")).toBe(source);
    expect(readFileSync(join(cwd, texts), "utf8")).toBe(textLibrary);
    expect(existsSync(output)).toBe(!error);
    if (error) return;

    const edited = readFileSync(join(output, screen), "utf8");
    expect(edited).toContain("# retain");
    expect(parse(edited)).toStrictEqual(parse(expected.source));
    expect(parse(readFileSync(join(output, texts), "utf8"))).toStrictEqual(parse(expected.textLibrary!));
    if (expected.eventModule) {
      expect(readFileSync(join(output, "Main.screen.VirtualEventModule.hmi.js"), "utf8")).toBe(expected.eventModule);
    }
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});

it.skipIf(!executable)("compares evaluated native scenes with the web viewer across both scenarios", async () => {
  await compareNativeScenes(executable!);
}, 60_000);
