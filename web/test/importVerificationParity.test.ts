import { createHash } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeAll, expect, it, vi } from "vitest";
import type { ScreenVerificationFiles, ScreenVerificationResult } from "../src/editor/verifyScreenImport";
import { contractCli } from "./contractCli";

// Keep the real desktop transport selection and main.tsx registration. No UI or language downloads.
vi.mock("react-dom/client", () => ({ createRoot: () => ({ render: vi.fn() }) }));
vi.mock("../src/App", () => ({ App: vi.fn() }));
vi.mock("../src/scriptEditing/languageAssets", () => ({
  subscribeLanguageAssets: vi.fn(), getLanguageAssetStatus: () => "ready", prepareLanguageAssets: async () => {},
}));

const cli = contractCli();
const seeds = [0x2def, 0x7f01];
let desktop: (input: string | null) => string;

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
    ["translation", { textLibrary: textLibrary.replace("Uruchom", "Praca") }, ["text_changed"]],
    ["stale helper", { ...renamed, eventModule: eventModule.replace("tap()", `tap${suffix}()`) }, ["script_module_changed"]],
    ["tag", { source: source.replace("Pump.Ready", "Pump.Fault") }, ["binding_changed"]],
    ["event", { eventModule: eventModule.replace("Write(1)", "Write(0)") }, ["event_changed"]],
    ["converter", { source: source.replace("Undefined", "Range") }, ["binding_changed"]],
    ["stacking", { source: source.replace(button + overlay, overlay + button) }, ["stacking_order_changed"]],
  ];
  return { original, pairs };
}

beforeAll(async () => {
  vi.stubGlobal("window", { chrome: { webview: { addEventListener: vi.fn() } } });
  vi.stubGlobal("document", { getElementById: () => ({}), documentElement: { dataset: {} } });
  try {
    await import("../src/main");
    desktop = (globalThis as typeof globalThis & { deifinuVerifyImportedScreen: typeof desktop })
      .deifinuVerifyImportedScreen;
    expect(desktop(null)).toBe("ready");
  } finally {
    vi.unstubAllGlobals();
  }
}, 90_000);

function* readbacks() {
  for (const seed of seeds) {
    const { original, pairs } = cases(seed);
    for (const [label, change, codes] of pairs) {
      const other = { ...original, ...change };
      for (const [expected, actual] of [[original, other], [other, original]] as const) {
        const context = [seed, label, expected === original ? "forward" : "reverse"].join(" ");
        const result = JSON.parse(desktop(JSON.stringify({ expected, actual }))) as ScreenVerificationResult;
        expect([result.screen, result.equal, result.differences.map((issue) => issue.code)], context)
          .toEqual(["Main", !codes.length, codes]);
        yield { expected, actual, context, result };
      }
    }
  }
}

it("checks desktop preflight and seeded readback verdicts in both directions", () => {
  // Only the desktop performs this preflight before authorizing a direct import.
  const preflight = (expected: ScreenVerificationFiles) =>
    JSON.parse(desktop(JSON.stringify({ expectedOnly: true, expected }))) as ScreenVerificationResult;
  for (const seed of seeds) {
    const { original } = cases(seed);
    expect(preflight(original)).toEqual({ screen: "Main", equal: true, differences: [] });
    const invalid = preflight({ ...original, eventModule: "export function tap( {" });
    expect(invalid.equal).toBe(false);
    expect(invalid.differences).toContainEqual(expect.objectContaining({ code: "expected_verification_unavailable" }));
  }
  const labels = [...readbacks()].map(({ context }) => context);
  expect(labels).toHaveLength(36);
  expect(new Set(labels).size).toBe(labels.length);
});

const devicePath = "Station/Panel";
const screenFile = "Main.screen.hmi.yml";
const sourcePath = [devicePath, "Screens", screenFile].join("/");
const digest = (text: string) => createHash("sha256").update(text).digest("hex");

function writePackage(folder: string, files: ScreenVerificationFiles) {
  const screens = join(folder, devicePath, "Screens");
  mkdirSync(screens, { recursive: true });
  function write(file: string, content: string | undefined) {
    if (content === undefined) return null;
    writeFileSync(join(screens, file), content, { flag: "wx" });
    return digest(content);
  }
  return {
    screen: write(screenFile, files.source),
    textLibrary: write("Main.screen.TextLibrary.hmi.yml", files.textLibrary),
    fontLibrary: write("Main.screen.FontLibrary.hmi.yml", files.fontLibrary),
    eventModule: write("Main.screen.VirtualEventModule.hmi.js", files.eventModule),
    triggerModule: write("Main.screen.VirtualTriggerModule.hmi.js", files.triggerModule),
  };
}

async function compareCli(mode: "--actual" | "--target-export") {
  const root = await mkdtemp(join(tmpdir(), "deifinu-verify-"));
  const pair = mode === "--actual";
  let count = 0;
  try {
    for (const { expected, actual, result, context } of readbacks()) {
      const dir = join(root, String(++count));
      const handoff = join(dir, "handoff");
      const approved = join(handoff, "approved");
      const fresh = join(dir, "fresh export");
      const files = writePackage(approved, expected);
      writePackage(fresh, actual);
      const planId = digest(context);
      if (!pair) {
        // A synthetic readback stamp, independent of either CLI's plan implementation.
        writeFileSync(join(handoff, "plan.json"), JSON.stringify({
          version: 1, planId, projectIdentity: "synthetic-project", targetIdentity: "synthetic-target",
          devicePath, diagnostics: [], canApprove: true,
          screens: [{
            edited: { name: "Main", sourcePath, files, hasKnownUnexportedContent: false, hasNestedGroups: false },
            baseline: null, target: null, replaceRequested: false, action: "create", diagnostics: [], changedTargetFiles: [],
          }],
        }), { flag: "wx" });
      }
      const run = cli.spawn(["tia", "verify", pair ? join(approved, sourcePath) : handoff,
        mode, pair ? join(fresh, sourcePath) : fresh]);
      if (run.error) throw run.error;
      const info = [context, run.stderr, run.stdout].join("\n");
      expect(run.status, info).toBe(result.equal ? 0 : 1);
      expect(run.stderr, info).toBe("");
      const path = pair ? screenFile : sourcePath;
      expect(JSON.parse(run.stdout) as unknown, info).toMatchObject({
        contract: "1.0", command: "tia verify", ok: result.equal, hash: pair ? null : planId, changed: [],
        diagnostics: result.differences.map(({ code }) => ({
          code, severity: "error", screen: result.screen, sourcePath: path,
        })),
        data: { screens: [{ name: result.screen, sourcePath: path, equal: result.equal }] },
      });
    }
    expect(count).toBe(36);
  } finally {
    await rm(root, { force: true, recursive: true });
  }
}

it.skipIf(cli.skip)("matches public tia verify screen pairs to desktop readback in both directions",
  () => compareCli("--actual"), 180_000);

it.skipIf(cli.skip)("matches public tia verify handoffs to desktop readback in both directions",
  () => compareCli("--target-export"), 180_000);
