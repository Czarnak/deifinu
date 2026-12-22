import { describe, expect, it } from "vitest";
import { authorizeProjectScripts, recordAuthoredGlobalScript, recordAuthoredProjectScript } from "../src/editor/projectScripts";
import { projectVciScreen } from "../src/editor/projection";
import { editScreen, type ScreenSourceFiles } from "../src/editor/screenEdits";
import type { Bundle } from "../src/generated/types";
import { createAppliedScriptCompiler } from "../src/scripts/appliedScriptCompiler";
import { appliedGlobals, resolveAppliedImport } from "../src/scripts/appliedScriptModules";
import { projectScriptTrustHash } from "../src/scripts/projectScriptReview";
import { readScriptCatalog } from "../src/scripts/scriptCatalog";
import { memoryEntries, readExampleJson } from "./helpers";

const sourcePath = "Station/A/Screens/Main.screen.hmi.yml";
const eventPath = "source/Station/A/Screens/Main.screen.VirtualEventModule.hmi.js";
const directoryA = "source/Station/A/Scripts";
const directoryB = "source/Station/B/Scripts";
const helperA = directoryA + "/Helpers.hmi.js";
const helperB = directoryB + "/Helpers.hmi.js";
const bridge = directoryA + "/Bridge.hmi.js";
const source = `#Version: 2.0
Screens:
  Main:
    ObjectType: HmiScreen
    Height: 240
    Width: 320
    Layers:
      Layer_0:
        ObjectType: HmiLayerPart
        Items:
          Button:
            ObjectType: HmiButton
            Height: 32
            Width: 120
`;
const helpers = "export function read() { return 1; }";
const forward = 'import * as helpers from "Helpers"; export function read() { return helpers.read(); }';
const action = (name: string) => ({
  op: "setEvent", item: "Button", layer: "Layer_0", event: "Tapped",
  action: { kind: "script", script: "lib.read();", imports: [{ alias: "lib", module: name }] },
} as const);

async function catalog(files: Record<string, string>, name?: string, sources: string[] = []) {
  const screen: ScreenSourceFiles = name ? editScreen({ source, batch: { screen: "Main", operations: [action(name)] } }) : { source };
  const contents = { ...files, ...(screen.eventModule && { [eventPath]: screen.eventModule }) };
  const entries = new Map(memoryEntries(contents).map(entry => [entry.path, entry]));
  const base = readExampleJson("bundle.json") as Bundle;
  const manifest: Bundle = { ...base, contents: { ...base.contents,
    sources: screen.eventModule ? [eventPath, ...sources] : sources, resources: Object.keys(files).filter(path => !sources.includes(path)),
  } };
  return readScriptCatalog(manifest, [projectVciScreen({ sourcePath, source: screen.source })], new Map(), entries);
}

async function author(key: string, files: Record<string, string>, name: string) {
  const before = await catalog({});
  const globals = await catalog(files);
  for (const [path, text] of Object.entries(files)) {
    const directory = path.slice(0, path.lastIndexOf("/"));
    recordAuthoredGlobalScript(key, { [path]: text }, before, globals, {
      op: "createGlobalScript", directory, name: path.slice(directory.length + 1, -".hmi.js".length), source: text,
    });
  }
  const applied = await catalog(files, name);
  recordAuthoredProjectScript(key, sourcePath, action(name), globals, applied);
  return applied;
}

// Inspect the exact catalog and compiler graph used by Run. Never execute a fixture.
describe("applied script imports", () => {
  it.each(["Helpers", "Bridge"])("does not grant A an authored import of B through %s", async name => {
    const key = "applied-only-b-" + name;
    const files = { [helperB]: helpers, ...(name === "Bridge" && { [bridge]: forward }) };
    const onlyB = await author(key, files, name);
    const isolated = authorizeProjectScripts(onlyB, key);
    expect(isolated.hasUnapproved).toBe(true);
    expect(isolated.catalog.modules.has(eventPath)).toBe(false);
    expect(isolated.catalog.modules.has(bridge)).toBe(false);
    expect(isolated.catalog.modules.has(helperB)).toBe(true);
    expect(() => createAppliedScriptCompiler(onlyB)(eventPath)).toThrow(/Helpers/);
  });

  it("supports matching names on separate devices without sharing eligibility", async () => {
    const key = "applied-both";
    const both = await author(key, { [helperA]: helpers, [helperB]: helpers, [bridge]: forward }, "Bridge");
    const isolated = authorizeProjectScripts(both, key);
    expect(isolated.hasUnapproved).toBe(false);
    expect(isolated.catalog.modules.has(eventPath)).toBe(true);
    expect(isolated.catalog.modules.has(helperA)).toBe(true);
    expect(isolated.catalog.modules.has(helperB)).toBe(true);
    expect(appliedGlobals(both).filter(([alias]) => alias === "Helpers")).toHaveLength(2);
    for (const current of [both, isolated.catalog]) {
      expect([...createAppliedScriptCompiler(current)(eventPath).keys()]).toEqual([eventPath, bridge, helperA]);
    }

    // Discarding an unapplied draft cannot help. Undo removes A's applied module, then reload restores it.
    const undone = await catalog({ [helperB]: helpers, [bridge]: forward }, "Bridge");
    expect(authorizeProjectScripts(undone, key).catalog.modules.has(eventPath)).toBe(false);
    expect(() => createAppliedScriptCompiler(undone)(eventPath)).toThrow(/Helpers/);
    const reopened = await catalog({ [helperB]: helpers, [helperA]: helpers, [bridge]: forward }, "Bridge");
    expect(authorizeProjectScripts(reopened, key).catalog.modules.has(eventPath)).toBe(true);
    expect([...createAppliedScriptCompiler(reopened)(eventPath).keys()]).toEqual([eventPath, bridge, helperA]);
  });

  it("rejects duplicate declarations on A before filtering unapproved or omitted sources", async () => {
    const key = "applied-ambiguous";
    await author(key, { [helperA]: helpers, [helperB]: helpers }, "Helpers");
    for (const text of [helpers, " ".repeat(16 * 1024 * 1024 + 1)]) {
      const current = await catalog({
        [helperA]: helpers, [helperB]: helpers, [directoryA + "/Nested/Other.hmi.js"]: text,
        [directoryA + "/Nested/Other.hmi.yml"]: "ScriptModules:\n  Helpers:\n    ScriptFile: Other.hmi.js\n",
      }, "Helpers");
      expect(current.diagnostics.some(d => d.code === "ambiguous-script-module")).toBe(true);
      expect(() => createAppliedScriptCompiler(current)(eventPath)).toThrow(/Helpers/);
      const isolated = authorizeProjectScripts(current, key).catalog;
      expect(isolated.modules.has(eventPath)).toBe(false);
      expect(isolated.modules.has(helperB)).toBe(true);
    }
  });

  it("requires the applied path, revision and device to match both the import index and the authored record", async () => {
    const key = "applied-revision";
    const both = await author(key, { [helperA]: helpers, [helperB]: helpers }, "Helpers");
    const event = both.modules.get(eventPath)!;
    const prior = both.modules.get(helperA)!;
    expect(resolveAppliedImport(both, event, "Helpers")).toBe(prior);
    const stale = { ...both, modules: new Map(both.modules).set(helperA, { ...prior, source: helpers + "// changed" }) };
    const misdirected = { ...both, globalsByDevice: new Map(both.globalsByDevice)
      .set("station/a", new Map([["Helpers", both.modules.get(helperB)!]])) };
    for (const invalid of [stale, misdirected]) {
      expect(authorizeProjectScripts(invalid, key).catalog.modules.has(eventPath)).toBe(false);
      expect(() => createAppliedScriptCompiler(invalid)(eventPath)).toThrow(/Helpers/);
    }
    const revised = await catalog({ [helperA]: helpers + "// changed", [helperB]: helpers }, "Helpers");
    expect(authorizeProjectScripts(revised, key).catalog.modules.has(eventPath)).toBe(false);
    expect(resolveAppliedImport(revised, event, "Helpers")).toBeUndefined();
    expect(await projectScriptTrustHash(revised)).not.toBe(await projectScriptTrustHash(both));
  });

  it("reserves names from source-only or missing JS companions without making them executable", async () => {
    const alias = directoryA + "/Nested/Other.hmi.yml";
    const script = alias.replace(".yml", ".js");
    const declaration = "ScriptModules:\n  Helpers:\n    ScriptFile: Other.hmi.js\n";
    for (const extra of [{ [alias]: declaration }, { [alias]: declaration, [script]: helpers }]) {
      const current = await catalog({ [helperA]: helpers, ...extra }, "Helpers", Object.keys(extra));
      expect(current.modules.has(script)).toBe(false);
      expect(() => createAppliedScriptCompiler(current)(eventPath)).toThrow(/Helpers/);
    }
  });

  it.each(['export { read } from "Helpers";', 'export function read() { return import("Helpers"); }'])(
    "does not bypass device resolution through %s", async source => {
      const foreign = await catalog({ [helperB]: helpers, [bridge]: source }, "Bridge");
      expect(() => createAppliedScriptCompiler(foreign)(eventPath)).toThrow(/Helpers/);
      const local = await catalog({ [helperA]: helpers, [helperB]: helpers, [bridge]: source }, "Bridge");
      expect([...createAppliedScriptCompiler(local)(eventPath).keys()]).toEqual([eventPath, bridge, helperA]);
    });

  it("keeps unavailable metadata out of the filename fallback and records device aliases in the trust hash", async () => {
    const meta = helperA.replace(".js", ".yml");
    const files = { [helperA]: helpers, [helperB]: helpers };
    const before = await catalog(files, "Helpers");
    for (const metadata of ["ScriptModules: [", "ScriptModules:\n  Helpers:\n    ScriptFile: Wrong.hmi.js\n"]) {
      const invalid = await catalog({ ...files, [meta]: metadata }, "Helpers");
      expect(() => createAppliedScriptCompiler(invalid)(eventPath)).toThrow(/Helpers/);
    }
    const changed = await catalog({ ...files, [meta]: "ScriptModules:\n  Other:\n    ScriptFile: Helpers.hmi.js\n" }, "Helpers");
    expect(await projectScriptTrustHash(changed)).not.toBe(await projectScriptTrustHash(before));
    expect(() => createAppliedScriptCompiler(changed)(eventPath)).toThrow(/Helpers/);
  });
});
