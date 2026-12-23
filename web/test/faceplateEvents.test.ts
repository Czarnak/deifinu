import { describe, expect, it } from "vitest";
import type { BundleEntry, BundleFaceplate, OpenedBundle } from "../src/bundle";
import { editScreenJson } from "../src/editor/cliBridge";
import { planProjectScreenEditBatch } from "../src/editor/projectScreenEdits";
import { projectVciScreen } from "../src/editor/projection";
import { checkSyntax } from "../src/language/syntax";
import { localScriptSeed, scriptBindings } from "../src/scriptEditing/localScriptSeed";
import { initialDraft } from "../src/scriptEditing/scriptDrafts";
import { syntaxInput } from "../src/scriptEditing/submission";
import { readInterfaceEvents } from "../src/scripts/faceplateEvents";

const sourcePath = "Screens/Demo.screen.hmi.yml";
const source = `#Version: 2.0
Screens:
  Demo:
    ObjectType: HmiScreen
    Width: 320
    Height: 240
    Layers:
      Layer_0:
        ObjectType: HmiLayerPart
        Items:
          Pump:
            ObjectType: HmiFaceplateContainer
            ContainedType: Outer_V_1_0
            Width: 80
            Height: 40
          Valve:
            ObjectType: HmiFaceplateContainer
            ContainedType: Outer_V_1_0
            Width: 80
            Height: 40
`;
const pulse = {
  name: "Pulse",
  params: [
    { name: "Code", typeSpecifier: "Int, 0x3", isArray: false },
    { name: "Ready", typeSpecifier: "Bool, 0x1", isArray: false },
  ],
};
const script = "if (Ready) HMIRuntime.Trace(Code);";
const operation = { op: "setEvent", item: "Pump", event: "Pulse", action: { kind: "script", script } } as const;
const path = "faceplates/Outer/definition.json";
const contentHash = "a".repeat(64);
function capture(events: unknown = [pulse]): BundleFaceplate {
  return {
    definition: { type: "Outer", version: "1.0", compiledName: "Outer_V_1_0", interfaceEvents: events },
    reference: { type: "Outer", version: "1.0", containedType: "Outer_V_1_0", contentHash, path },
  };
}

function project(faces: BundleFaceplate[], pinned = contentHash) {
  const entries: BundleEntry[] = [
    { path: "bundle.json", read: () => Promise.resolve(JSON.stringify({ contents: { sources: ["source/" + sourcePath] } })) },
    { path: "source/" + sourcePath, read: () => Promise.resolve(source) },
  ];
  const screen = projectVciScreen({ source, sourcePath,
    resolveFaceplate: () => ({ status: "resolved", path, contentHash: pinned }) });
  const bundle = {
    faceplates: new Map(faces.map((face) => [face.reference.path, face])), tagTables: [],
    screens: [screen], scriptCatalog: { screens: new Map() }, entries: new Map(entries.map(e => [e.path, e])),
  } as unknown as OpenedBundle;
  return { entries, screen, bundle };
}

function plan(faces: BundleFaceplate[], pinned = contentHash) {
  const { entries, screen, bundle } = project(faces, pinned);
  return planProjectScreenEditBatch(entries, screen, "screens/Demo.json", [operation], bundle);
}

describe("captured faceplate interface events", () => {
  it("writes ordered parameters to the module and binds only the selected instance", async () => {
    const { changes, result } = await plan([capture()]);
    expect(result.diagnostics).toEqual([]);
    expect(result.eventModule).toContain("export async function Deifinu_Pulse_1(item, Code, Ready)");
    expect(result.source).toContain("EventName: Pulse");
    expect(result.source).toContain("VirtualEventModule.Deifinu_Pulse_1");
    expect(result.source.split("Valve:")[1]).not.toContain("EventHandlers:");
    expect(changes.map(change => change.path)).toContain("source/Screens/Demo.screen.VirtualEventModule.hmi.js");
  });

  it("discovers the exact version in the editor and passes its typed arguments into the draft and language service", async () => {
    const { bundle } = project([capture()]);
    const target = { kind: "event", layer: "Layer_0", item: "Pump", binding: "Pulse", sourcePath } as const;
    const seed = localScriptSeed(bundle, target)!;
    expect(seed.readOnly).toBe(false);
    const input = await syntaxInput(bundle, { ...initialDraft(seed), text: script });
    expect(input.interfaceParams).toEqual([
      { name: "Code", type: "Int", isArray: false }, { name: "Ready", type: "Bool", isArray: false },
    ]);
    const result = checkSyntax(input);
    expect(result.problems).toEqual([]);
    expect(result.signature).toContain("(item, Code, Ready)");
    expect(localScriptSeed(project([capture()], "b".repeat(64)).bundle, target)).toBeUndefined();
    expect(scriptBindings("HmiFaceplateContainer", bundle, "Outer_V_2_0").events).not.toContain("Pulse");
  });

  it("retains ordered array and zero-argument signatures and avoids implicit scene-event collisions", () => {
    const frames = { name: "Frames", params: [{ name: "Names", typeSpecifier: "String, 0xE", isArray: true }] };
    const empty = { name: "Done", params: [] };
    expect(readInterfaceEvents([frames, empty, { ...pulse, name: "Activated" }, { ...pulse, name: "Tapped" }]))
      .toEqual([{ name: "Frames", params: [{ name: "Names", type: "String", isArray: true }] }, empty]);
    expect(readInterfaceEvents(undefined)).toEqual([]);
  });

  it("accepts only project-supplied metadata in the CLI bridge", () => {
    const batch = { screen: "Demo", operations: [{ ...operation, interfaceEvents: [pulse] }] };
    const run = (metadata: object) => JSON.parse(editScreenJson(JSON.stringify({ source, batch, ...metadata }))) as {
      source: string; eventModule?: string; diagnostics: unknown[];
    };
    expect(run({})).toMatchObject({ source, diagnostics: [{ code: "unsupported_event" }] });
    expect(run({ faceplateEvents: { Outer_V_1_0: [pulse] } }).eventModule).toContain("(item, Code, Ready)");
    expect(run({ faceplateEvents: { Outer_V_2_0: [pulse] } })).toMatchObject({ source, diagnostics: [{ code: "unsupported_event" }] });
  });

  it("rejects missing, stale, ambiguous or inconsistent captures", async () => {
    const duplicate = capture();
    duplicate.reference.path = "faceplates/copy.json";
    const wrongVersion = capture();
    wrongVersion.definition = { ...wrongVersion.definition, version: "2.0" };
    wrongVersion.reference.path = "faceplates/wrong.json";
    for (const result of [await plan([]), await plan([capture()], "b".repeat(64)),
      await plan([capture(), duplicate]), await plan([wrongVersion]), await plan([capture(), wrongVersion])]) {
      expect(result.changes).toEqual([]);
      expect(result.result.diagnostics[0]?.severity).toBe("error");
    }
  });

  it("protects the original source against malformed or ambiguous signatures", async () => {
    for (const declarations of [[pulse, pulse], [pulse, { ...pulse, name: "pulse" }], [{ name: "Pulse" }],
      ...["item", "async value", "value) {} //", "class", "Code", "await"].map(name =>
        [{ ...pulse, params: [pulse.params[0], { ...pulse.params[1], name }] }]),
      [{ ...pulse, params: [{ name: "X", typeSpecifier: "Unknown" }] }],
      [{ ...pulse, params: [{ name: "X", typeSpecifier: "Int, 0xE", isArray: false }] }]]) {
      const { result, changes } = await plan([capture(declarations)]);
      expect(changes).toEqual([]);
      expect(result.source).toBe(source);
      expect(result.diagnostics[0]?.severity).toBe("error");
    }
  });
});
