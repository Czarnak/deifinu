import { execFileSync } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runInNewContext } from "node:vm";
import { expect, it, vi } from "vitest";
import type { ScreenVerificationFiles, ScreenVerificationResult } from "../src/editor/verifyScreenImport";

// Keep the real desktop transport selection and main.tsx registration. No UI or language downloads.
vi.mock("react-dom/client", () => ({ createRoot: () => ({ render: vi.fn() }) }));
vi.mock("../src/App", () => ({ App: vi.fn() }));
vi.mock("../src/scriptEditing/languageAssets", () => ({
  subscribeLanguageAssets: vi.fn(), getLanguageAssetStatus: () => "ready", prepareLanguageAssets: async () => {},
}));

type Entry = (input: string) => string;

async function builtCliEntry(): Promise<Entry> {
  const dir = await mkdtemp(join(tmpdir(), "deifinu-verify-"));
  try {
    const file = join(dir, "editor-cli.js");
    execFileSync(process.execPath, ["scripts/build-cli-editor.mjs", file], {
      cwd: new URL("../", import.meta.url), windowsHide: true,
    });
    const bundle = await readFile(file, "utf8");
    return runInNewContext(bundle + "\nDeifinuEditor.verifyScreenJson", { TextEncoder, TextDecoder }) as Entry;
  } finally {
    await rm(dir, { force: true, recursive: true });
  }
}

function cases(seed: number) {
  const suffix = 1 + ((Math.imul(seed, 1664525) + 1013904223) >>> 0) % 9999;
  const button = `          Start:
            ObjectType: HmiButton
            Width: 80
            Height: 40
            Text: TextLibrary.Text_0
            EventHandlers:
              EventHandler_0:
                EventName: Tapped
                Script: VirtualEventModule.tap
            Dynamics:
              Enabled:
                Property: Enabled
                Tag: Pump.Ready
                ValueConverter: ValueConverter_0
`;
  const overlay = `          Overlay:
            ObjectType: HmiRectangle
            Left: 30
            Width: 70
            Height: 40
`;
  const source = `#Version: 2.0
Screens:
  Main:
    ObjectType: HmiScreen
    ValueConverters:
      ValueConverter_0:
        ObjectType: HmiValueConverter
        ConditionType: Undefined
    Layers:
      Layer_0:
        ObjectType: HmiLayerPart
        Items:
${button}${overlay}`;
  const eventModule = "export function tap() { Tags('Run').Write(1) } function helper() { tap() }";
  const textLibrary = `#Version: 2.0
TextLibraries:
  TextLibrary:
    Languages: [en-US, pl-PL]
    Entries:
      Text_0:
        Text: [Start, Uruchom]
`;
  const original = { source, eventModule, textLibrary };
  const renamed = {
    source: source.replaceAll("_0", `_${suffix}`).replace("VirtualEventModule.tap", `VirtualEventModule.tap${suffix}`),
    eventModule: eventModule.replaceAll("tap()", `tap${suffix}()`),
    textLibrary: textLibrary.replace("Text_0", `Text_${suffix}`),
  };
  // Layer names are identities, unlike generated handler, converter and text entry numbers.
  renamed.source = renamed.source.replace(`Layer_${suffix}`, "Layer_0");
  const pairs: [string, Partial<ScreenVerificationFiles>, string[]][] = [
    ["comments", { source: source + "# comment\n", eventModule: "// comment\n" + eventModule }, []],
    ["generated IDs and calls", renamed, []],
    ["translation order", { textLibrary: textLibrary.replace("en-US, pl-PL", "pl-PL, en-US")
      .replace("Start, Uruchom", "Uruchom, Start") }, []],
    ["stale helper", { ...renamed, eventModule: eventModule.replace("tap()", `tap${suffix}()`) }, ["script_module_changed"]],
    ["tag", { source: source.replace("Pump.Ready", "Pump.Fault") }, ["binding_changed"]],
    ["event", { eventModule: eventModule.replace("Write(1)", "Write(0)") }, ["event_changed"]],
    ["converter", { source: source.replace("Undefined", "Range") }, ["binding_changed"]],
    ["stacking", { source: source.replace(button + overlay, overlay + button) }, ["stacking_order_changed"]],
  ];
  return { original, pairs };
}

it("agrees on seeded readback verdicts and categories through both shipped entry points", async () => {
  const cli = await builtCliEntry();
  vi.stubGlobal("window", { chrome: { webview: { addEventListener: vi.fn() } } });
  vi.stubGlobal("document", { getElementById: () => ({}), documentElement: { dataset: {} } });
  try {
    await import("../src/main");
    const desktop = (globalThis as typeof globalThis & { deifinuVerifyImportedScreen: (input: string | null) => string })
      .deifinuVerifyImportedScreen;
    expect(desktop(null)).toBe("ready");
    for (const seed of [0x2def, 0x7f01]) {
      const { original, pairs } = cases(seed);
      for (const verify of [cli, desktop]) {
        const preflight = (expected: ScreenVerificationFiles) =>
          JSON.parse(verify(JSON.stringify({ expectedOnly: true, expected }))) as ScreenVerificationResult;
        expect(preflight(original)).toEqual({ screen: "Main", equal: true, differences: [] });
        expect(preflight({ ...original, eventModule: "export function tap( {" }).differences)
          .toContainEqual(expect.objectContaining({ code: "expected_verification_unavailable" }));
      }
      for (const [label, change, codes] of pairs) {
        const other = { ...original, ...change };
        for (const [expected, actual] of [[original, other], [other, original]]) {
          const input = JSON.stringify({ expected, actual });
          for (const [client, verify] of [["CLI", cli], ["desktop", desktop]] as const) {
            const result = JSON.parse(verify(input)) as ScreenVerificationResult;
            expect([result.screen, result.equal, result.differences.map((issue) => issue.code)],
              `${client} seed ${seed} ${label}`).toEqual(["Main", !codes.length, codes]);
          }
        }
      }
    }
  } finally {
    vi.unstubAllGlobals();
  }
}, 90_000);
