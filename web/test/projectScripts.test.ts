import { describe, expect, it } from "vitest";
import { editGlobalScripts, type GlobalScriptOperation } from "../src/editor/globalScriptEdits";
import { projectVciScreen } from "../src/editor/projection";
import { authorizeProjectScripts, recordAuthoredGlobalScript, recordAuthoredProjectScript } from "../src/editor/projectScripts";
import { editScreen, type ScreenEditOperation, type ScreenSourceFiles } from "../src/editor/screenEdits";
import type { Bundle } from "../src/generated/types";
import { compileScriptModule } from "../src/scripts/compileScriptFactory";
import { readScriptCatalog } from "../src/scripts/scriptCatalog";
import { memoryEntries, readExampleJson } from "./helpers";

const sourcePath = "Station/Panel/Screens/Pump.screen.hmi.yml";
const stem = "source/Station/Panel/Screens/Pump.screen";
const eventPath = stem + ".VirtualEventModule.hmi.js";
const triggerPath = stem + ".VirtualTriggerModule.hmi.js";
const detachedPath = "source/Station/Panel/Screens/Detached.screen.VirtualEventModule.hmi.js";
const globalsDir = "source/Station/Panel/Scripts/";
const source = `#Version: 2.0
Screens:
  Pump:
    ObjectType: HmiScreen
    Height: 240
    Width: 320
    Layers:
      Layer_0:
        ObjectType: HmiLayerPart
        Items:
          Main:
            ObjectType: HmiButton
            Height: 32
            Width: 120
          Caption:
            ObjectType: HmiTextItem
            Height: 12
            Width: 80
`;
const setTag: ScreenEditOperation = {
  op: "setEvent", item: "Main", layer: "Layer_0", event: "Tapped", action: { kind: "setTag", tag: "Pump", value: 3 },
};

async function catalog(files: ScreenSourceFiles, extra: Record<string, string> = {}) {
  const contents = {
    ...(files.eventModule === undefined ? {} : { [eventPath]: files.eventModule }),
    ...(files.triggerModule === undefined ? {} : { [triggerPath]: files.triggerModule }),
    ...extra,
  };
  const entries = new Map(memoryEntries(contents).map((entry) => [entry.path, entry]));
  const base = readExampleJson("bundle.json") as Bundle;
  const manifest: Bundle = { ...base, contents: { ...base.contents,
    sources: [...entries.keys()].filter((path) => !path.startsWith(globalsDir)),
    resources: [...entries.keys()].filter((path) => path.startsWith(globalsDir)),
  } };
  return readScriptCatalog(manifest, [projectVciScreen({ sourcePath, source: files.source })], new Map(), entries);
}

function authored(operation: ScreenEditOperation, files: ScreenSourceFiles = { source }): ScreenSourceFiles {
  const result = editScreen({ ...files, batch: { screen: "Pump", operations: [operation] } });
  expect(result.diagnostics).toEqual([]);
  return result;
}

function creation(name: string, source: string): GlobalScriptOperation {
  return { op: "createGlobalScript", directory: globalsDir.slice(0, -1), name, source };
}

async function exportedFixture(source: string, runtime: object, imports: Readonly<Record<string, unknown>> = {}):
  Promise<Readonly<Record<string, unknown>>> {
  const program = compileScriptModule(source, (name) => Object.hasOwn(imports, name) ? name : undefined);
  const compiled: unknown = await import(/* @vite-ignore */ `data:text/javascript,${encodeURIComponent(program.source)}`);
  const { default: createExports } = compiled as { default: (...args: unknown[]) => Readonly<Record<string, unknown>> };
  return createExports(undefined, undefined, runtime, undefined, undefined, (name: string) => imports[name]);
}

async function invokeFixture(exports: Readonly<Record<string, unknown>>, name: string): Promise<void> {
  const handler = exports[name];
  if (typeof handler !== "function") throw new Error(`Fixture export ${name} is unavailable.`);
  await Promise.resolve(Reflect.apply(handler, undefined, []) as unknown);
}

describe("editable project script provenance", () => {
  it("only credits the exact body with its original line endings and blank lines", async () => {
    const key = "project-script-provenance-blank-lines";
    const start = { source: source.replaceAll("\n", "\r\n") };
    const body = "\r\n/** Prędkość 🟢 */\r\nHMIRuntime.Trace(1);\r\n";
    const event = (script: string) => ({ ...setTag, action: { kind: "script", script } } as const);
    const before = await catalog(start);
    const after = await catalog(authored(event(body), start));
    for (const script of [body.trim(), body.replaceAll("\r\n", "\n")]) {
      recordAuthoredProjectScript(key, sourcePath, event(script), before, after);
      expect(authorizeProjectScripts(after, key).catalog.modules.size).toBe(0);
    }
    recordAuthoredProjectScript(key, sourcePath, event(body), before, after);
    expect(authorizeProjectScripts(after, key).catalog.modules.has(eventPath)).toBe(true);
  });

  it("runs a button's exact static imports only while the whole global dependency chain is authored", async () => {
    const palette = globalsDir + "Palette.hmi.js";
    const helper = globalsDir + "Colors.hmi.js";
    const paletteSource = 'import * as colors from "Colors";\nexport function paint() { colors.red(); }';
    const helperSource = 'export function red() { HMIRuntime.Trace("red"); }';
    const start = await catalog({ source });
    const withPalette = await catalog({ source }, { [palette]: paletteSource });
    const globals = { [palette]: paletteSource, [helper]: helperSource };
    const withGlobals = await catalog({ source }, globals);
    const imports = [{ alias: "palette", module: "Palette" }];
    const operation = { ...setTag, action: { kind: "script" as const, script: "palette.paint();", imports } };
    const files = authored(operation);
    const eventModule = files.eventModule;
    if (!eventModule) throw new Error("Missing authored event module.");
    const after = await catalog(files, globals);
    const key = "project-script-authored-global-chain";
    recordAuthoredGlobalScript(key, { [palette]: paletteSource }, start, withPalette, creation("Palette", paletteSource));
    recordAuthoredProjectScript(key, sourcePath, operation, withGlobals, after);
    expect(authorizeProjectScripts(after, key).catalog.modules.size).toBe(0);

    recordAuthoredGlobalScript(key, { [helper]: helperSource }, withPalette, withGlobals, creation("Colors", helperSource));
    const authorized = authorizeProjectScripts(after, key);
    expect(authorized.hasUnapproved).toBe(false);
    expect([...authorized.catalog.globals.keys()]).toEqual(["Palette", "Colors"]);
    const isolatedEvent = authorized.catalog.modules.get(eventPath)?.source;
    if (!isolatedEvent) throw new Error("Missing authorized button handler.");
    const traces: string[] = [];
    const runtime = { Trace: (text: string) => traces.push(text) };
    const colors = await exportedFixture(helperSource, runtime);
    const paletteExports = await exportedFixture(paletteSource, runtime, { Colors: colors });
    const event = await exportedFixture(isolatedEvent, runtime, { Palette: paletteExports });
    await invokeFixture(event, "Deifinu_Tapped_1");
    expect(traces).toEqual(["red"]);

    const implicit = { ...operation, event: "Up", action: { kind: "script" as const, script: "palette.paint();" } };
    const withImplicit = await catalog(authored(implicit, files), globals);
    recordAuthoredProjectScript(key, sourcePath, implicit, after, withImplicit);
    const limited = authorizeProjectScripts(withImplicit, key);
    expect(limited.catalog.screens.get(sourcePath)?.events.map(({ event }) => event)).toEqual(["Tapped"]);
    expect(limited.hasUnapproved).toBe(true);

    const changed = await catalog(files, { ...globals, [helper]: helperSource + "\n// external edit" });
    expect(authorizeProjectScripts(changed, key).catalog.modules.size).toBe(0);
    const rebound = await catalog({ ...files, eventModule: eventModule.replace('from "Palette"', 'from "Colors"') }, globals);
    expect(authorizeProjectScripts(rebound, key).catalog.screens.get(sourcePath)?.events ?? []).toEqual([]);
  });

  it.each([
    ["used", "const draw = () => palette.paint(); draw();", ["Palette"]],
    ["shadowed", "const palette = { paint() {} }; palette.paint();", []],
    ["unused", "const label = 'palette.paint()';", []],
  ] as const)("rechecks a %s namespace when applying a second edit to the same event", async (scenario, script, expected) => {
    const key = "project-script-second-apply-" + scenario;
    const path = globalsDir + "Palette.hmi.js";
    const text = "export function paint() {}";
    const globals = { [path]: text };
    const before = await catalog({ source }, globals);
    recordAuthoredGlobalScript(key, globals, await catalog({ source }), before, creation("Palette", text));
    const pick = { ...setTag, action: { kind: "script" as const, script: "palette.paint();",
      imports: [{ alias: "palette", module: "Palette" }] } };
    const first = authored(pick);
    const applied = await catalog(first, globals);
    recordAuthoredProjectScript(key, sourcePath, pick, before, applied);
    expect(authorizeProjectScripts(applied, key).catalog.modules.get(eventPath)?.imports).toEqual(["Palette"]);

    // Apply cleared the pending picker. The next edit submits only the handler body.
    const second = { ...setTag, action: { kind: "script" as const, script } };
    const next = authored(second, first);
    const current = await catalog(next, globals);
    recordAuthoredProjectScript(key, sourcePath, second, applied, current);
    const isolated = authorizeProjectScripts(current, key).catalog;
    expect(isolated.modules.get(eventPath)?.imports).toEqual(expected);
    expect(isolated.modules.get(eventPath)?.source).toContain(script);
    if (scenario === "used") {
      const changed = await catalog(next, { [path]: text + "// external edit" });
      expect(authorizeProjectScripts(changed, key).catalog.modules.has(eventPath)).toBe(false);
    }
  });

  it("does not inherit a rewritten namespace declaration on a subsequent body edit", async () => {
    const key = "project-script-second-apply-rewritten";
    const path = globalsDir + "Palette.hmi.js";
    const text = "export function paint() {}";
    const globals = { [path]: text };
    const before = await catalog({ source }, globals);
    recordAuthoredGlobalScript(key, globals, await catalog({ source }), before, creation("Palette", text));
    const pick = { ...setTag, action: { kind: "script" as const, script: "palette.paint();",
      imports: [{ alias: "palette", module: "Palette" }] } };
    const first = authored(pick);
    const applied = await catalog(first, globals);
    recordAuthoredProjectScript(key, sourcePath, pick, before, applied);
    const second = { ...setTag, action: { kind: "script" as const, script: "palette.paint(); palette.paint();" } };
    const next = authored(second, first);
    const current = await catalog({ ...next, eventModule: next.eventModule!.replace("import *", "import  *") }, globals);
    recordAuthoredProjectScript(key, sourcePath, second, applied, current);
    expect(authorizeProjectScripts(current, key).catalog.modules.has(eventPath)).toBe(false);
  });

  it("does not grant imported script code trust merely because the user edits another line", async () => {
    const path = globalsDir + "Captured.hmi.js";
    const captured = 'HMIRuntime.Trace("captured");';
    const edited = `${captured}\nexport function added() { return 1; }`;
    const before = await catalog({ source }, { [path]: captured });
    const after = await catalog({ source }, { [path]: edited });
    const key = "project-script-refuses-authorship-of-imported-code";
    recordAuthoredGlobalScript(key, { [path]: edited }, before, after, {
      op: "setGlobalScript", path: globalsDir + "Captured.hmi.yml", source: edited,
    });
    const authorized = authorizeProjectScripts(after, key);
    expect(authorized.hasUnapproved).toBe(true);
    expect(authorized.catalog.globals.size).toBe(0);
  });

  it("requires a matching Create and proof of absence before crediting a new global module", async () => {
    const key = "project-script-prove-creation";
    const path = globalsDir + "Palette.hmi.js";
    const text = "export function paint() {}";
    const claimed = { [path]: text };
    const before = await catalog({ source });
    const after = await catalog({ source }, claimed);
    recordAuthoredGlobalScript(key, claimed, before, after);
    recordAuthoredGlobalScript(key, claimed, before, after, creation("Other", text));
    recordAuthoredGlobalScript(key, claimed, before, after, {
      op: "setGlobalScript", path: globalsDir + "Palette.hmi.yml", source: text,
    });
    expect(authorizeProjectScripts(after, key).catalog.modules.size).toBe(0);
    recordAuthoredGlobalScript(key, claimed, before, after, creation("Palette", text));
    expect(authorizeProjectScripts(after, key).catalog.modules.has(path)).toBe(true);
  });

  it.each(["file", "bundle"])("does not grant authorship after shortening a source omitted at the %s limit", async limit => {
    const key = "project-script-omitted-" + limit;
    const path = globalsDir + "Captured.hmi.js";
    const text = "export function paint() {}";
    const size = 16 * 1024 * 1024;
    const filler = "/*" + " ".repeat(size - 4) + "*/";
    const extra: Record<string, string> = {};
    if (limit === "bundle") {
      for (let i = 0; i < 4; i++) extra[globalsDir + "First" + i + ".hmi.js"] = filler;
    }
    const before = await catalog({ source }, { ...extra, [path]: limit === "bundle" ? text : filler + " " });
    expect(before.modules.has(path)).toBe(false);
    expect(before.diagnostics).toContainEqual(expect.objectContaining({ code: "unreadable-script-source", path }));
    const claimed = { [path]: text };
    const after = await catalog({ source }, claimed);
    recordAuthoredGlobalScript(key, claimed, before, after, {
      op: "setGlobalScript", path: globalsDir + "Captured.hmi.yml", source: text,
    });
    recordAuthoredGlobalScript(key, claimed, before, after, creation("Captured", text));
    expect(authorizeProjectScripts(after, key).catalog.modules.size).toBe(0);
  });

  it("does not credit a previously omitted screen companion as a new handler", async () => {
    const key = "project-script-omitted-companion";
    const before = await catalog({ source, eventModule: " ".repeat(16 * 1024 * 1024 + 1) });
    const after = await catalog(authored(setTag));
    expect(before.modules.has(eventPath)).toBe(false);
    recordAuthoredProjectScript(key, sourcePath, setTag, before, after);
    expect(authorizeProjectScripts(after, key).catalog.modules.size).toBe(0);
  });

  it("retains exact app authorship through a global function rename and a local module rename", async () => {
    const js = globalsDir + "Palette.hmi.js";
    const yaml = globalsDir + "Palette.hmi.yml";
    const palette = 'export function paint() { HMIRuntime.Trace("red"); }';
    const data = { [js]: palette, [yaml]: "ScriptModules:\n  Palette:\n    ObjectType: HmiScriptModule\n    ScriptFile: Palette.hmi.js\n" };
    const key = "project-script-authored-rename";
    const start = await catalog({ source });
    const withGlobal = await catalog({ source }, data);
    recordAuthoredGlobalScript(key, { [js]: palette }, start, withGlobal, creation("Palette", palette));
    const operation = { ...setTag, action: { kind: "script" as const, script: "palette.paint();",
      imports: [{ alias: "palette", module: "Palette" }] } };
    const files = authored(operation);
    const eventModule = files.eventModule;
    if (!eventModule) throw new Error("Missing authored event module.");
    let before = await catalog(files, data);
    recordAuthoredProjectScript(key, sourcePath, operation, withGlobal, before);
    const current: Record<string, string> = { ...data, [eventPath]: eventModule };
    const steps: GlobalScriptOperation[] = [
      { op: "renameGlobalFunction", path: yaml, from: "paint", to: "draw" },
      { op: "renameGlobalScript", path: yaml, name: "Swatch" },
    ];
    for (const step of steps) {
      const { changes, diagnostics } = editGlobalScripts({ files: current, baseline: [], operations: [step] });
      expect(diagnostics).toEqual([]);
      for (const [path, contents] of Object.entries(changes)) {
        if (contents === null) delete current[path];
        else current[path] = contents;
      }
      const { [eventPath]: updated = "", ...globals } = current;
      const after = await catalog({ ...files, eventModule: updated }, globals);
      recordAuthoredGlobalScript(key, changes, before, after, step);
      const authorized = authorizeProjectScripts(after, key);
      expect(authorized.hasUnapproved).toBe(false);
      expect(authorized.catalog.modules.get(eventPath)?.source).toContain("palette.draw()");
      expect(authorized.catalog.modules.get(eventPath)?.imports).toEqual([step.op === "renameGlobalScript" ? "Swatch" : "Palette"]);
      before = after;
    }
  });

  it("isolates only the exact authored binding and flags both module byte changes and detached scripts", async () => {
    const recoveryKey = "project-script-provenance-module";
    const files = authored(setTag);
    if (!files.eventModule) throw new Error("Missing authored event module.");
    const before = await catalog({ source });
    const after = await catalog(files);
    expect(authorizeProjectScripts(after, recoveryKey).catalog.modules.size).toBe(0);
    recordAuthoredProjectScript(recoveryKey, sourcePath, setTag, before, after);

    const allowed = authorizeProjectScripts(after, recoveryKey);
    expect(allowed.hasUnapproved).toBe(false);
    expect(allowed.catalog.screens.get(sourcePath)?.events).toMatchObject([{ itemPath: ["Pump", "Layer_0", "Main"], event: "Tapped" }]);
    expect(allowed.catalog.modules.get(eventPath)?.source).toBe(after.screens.get(sourcePath)?.events[0]?.source);
    expect(allowed.catalog.modules.get(eventPath)?.source).not.toContain("Global definition area");
    expect(authorizeProjectScripts(after, "other-project").catalog.modules.size).toBe(0);

    const changed = await catalog({ ...files, eventModule: files.eventModule + "// external change\n" });
    const limited = authorizeProjectScripts(changed, recoveryKey);
    expect(limited.hasUnapproved).toBe(true);
    expect(limited.catalog.modules.get(eventPath)?.source).toBe(allowed.catalog.modules.get(eventPath)?.source);

    const detached = await catalog(files, { [detachedPath]: "export async function Detached() { return 7; }" });
    const allowedWithDetached = authorizeProjectScripts(detached, recoveryKey);
    expect(allowedWithDetached.hasUnapproved).toBe(true);
    expect([...allowedWithDetached.catalog.modules.keys()]).toEqual([eventPath]);
  });

  it("rejects moved attachments, changed function text and a different action claiming authorship", async () => {
    const recoveryKey = "project-script-provenance-binding";
    const files = authored(setTag);
    if (!files.eventModule) throw new Error("Missing authored event module.");
    const before = await catalog({ source });
    const after = await catalog(files);
    recordAuthoredProjectScript(recoveryKey, sourcePath, {
      ...setTag, action: { kind: "setTag", tag: "Pump", value: 999 },
    }, before, after);
    expect(authorizeProjectScripts(after, recoveryKey).catalog.modules.size).toBe(0);
    recordAuthoredProjectScript(recoveryKey, sourcePath, setTag, before, after);

    const moved = await catalog({ ...files, source: files.source.replace("          Main:", "          Renamed:") });
    const changed = await catalog({ ...files, eventModule: files.eventModule.replace('("Pump", 3)', '("Pump", 4)') });
    for (const candidate of [moved, changed]) {
      const approval = authorizeProjectScripts(candidate, recoveryKey);
      expect(approval.hasUnapproved).toBe(true);
      expect(approval.catalog.modules.size).toBe(0);
    }
  });

  it("revokes isolated authorship when the same item attachment is retyped", async () => {
    const recoveryKey = "project-script-provenance-retype";
    const files = authored(setTag);
    const before = await catalog({ source });
    const after = await catalog(files);
    recordAuthoredProjectScript(recoveryKey, sourcePath, setTag, before, after);
    expect(authorizeProjectScripts(after, recoveryKey).catalog.modules.has(eventPath)).toBe(true);

    const changed = await catalog({
      ...files, source: files.source.replace("ObjectType: HmiButton", "ObjectType: HmiRectangle"),
    });
    const original = after.screens.get(sourcePath)?.events[0];
    expect(original?.itemType).toBe("HmiButton");
    expect(changed.screens.get(sourcePath)?.events[0]).toMatchObject({
      itemId: original?.itemId, itemPath: original?.itemPath, event: original?.event, itemType: "HmiRectangle",
    });
    const revoked = authorizeProjectScripts(changed, recoveryKey);
    expect(revoked.hasUnapproved).toBe(true);
    expect(revoked.catalog.modules.size).toBe(0);
  });

  it("does not grant authorship of an existing function or a changed trigger schedule", async () => {
    const recoveryKey = "project-script-provenance-trigger";
    const before = await catalog({ source });
    const files = authored(setTag);
    const after = await catalog(files);
    recordAuthoredProjectScript(recoveryKey, sourcePath, {
      ...setTag, action: { kind: "existing", functionName: "Deifinu_Tapped_1" },
    }, before, after);
    expect(authorizeProjectScripts(after, recoveryKey).catalog.modules.size).toBe(0);

    const property: ScreenEditOperation = {
      op: "setPropertyScript", item: "Caption", layer: "Layer_0", property: "Text", script: 'return "Pump";',
    };
    const propertyFiles = authored(property);
    const propertyCatalog = await catalog(propertyFiles);
    recordAuthoredProjectScript(recoveryKey, sourcePath, property, before, propertyCatalog);
    expect(authorizeProjectScripts(propertyCatalog, recoveryKey).catalog.modules.has(triggerPath)).toBe(true);
    const scheduled = await catalog({
      ...propertyFiles, source: propertyFiles.source.replace("TagTriggerMode: Automatic", "TagTriggerMode: Unknown"),
    });
    const unauthorized = authorizeProjectScripts(scheduled, recoveryKey);
    expect(unauthorized.hasUnapproved).toBe(true);
    expect(unauthorized.catalog.modules.size).toBe(0);
  });

  it("runs a locally authored sibling call only when the sibling attachment is also approved", async () => {
    const down = { ...setTag, event: "Down" } as const;
    const caller = { ...setTag, action: { kind: "script", script: "return Deifinu_Down_1(item, x, y, modifiers, trigger);" } } as const;
    const independent = { ...setTag, event: "Up", action: { kind: "script", script: 'HMIRuntime.Trace("Up");' } } as const;
    const start = await catalog({ source });
    const withDown = authored(down);
    const downCatalog = await catalog(withDown);
    const withCaller = authored(caller, withDown);
    const callerCatalog = await catalog(withCaller);
    const finalCatalog = await catalog(authored(independent, withCaller));

    const both = "project-script-provenance-approved-sibling";
    recordAuthoredProjectScript(both, sourcePath, down, start, downCatalog);
    recordAuthoredProjectScript(both, sourcePath, caller, downCatalog, callerCatalog);
    recordAuthoredProjectScript(both, sourcePath, independent, callerCatalog, finalCatalog);
    const approved = authorizeProjectScripts(finalCatalog, both);
    expect(approved.hasUnapproved).toBe(false);
    const approvedSource = approved.catalog.modules.get(eventPath)?.source;
    if (!approvedSource) throw new Error("Missing isolated sibling module.");

    const writes: [string, number][] = [];
    const traces: string[] = [];
    const runtime = {
      Tags: { SysFct: { SetTagValue: (tag: string, value: number) => writes.push([tag, value]) } },
      Trace: (text: string) => traces.push(text),
    };
    const exactExports = await exportedFixture(approvedSource, runtime);
    await invokeFixture(exactExports, "Deifinu_Tapped_1");
    expect(writes.splice(0)).toEqual([["Pump", 3]]);

    const callerOnly = "project-script-provenance-unapproved-sibling";
    recordAuthoredProjectScript(callerOnly, sourcePath, caller, downCatalog, callerCatalog);
    recordAuthoredProjectScript(callerOnly, sourcePath, independent, callerCatalog, finalCatalog);
    const limited = authorizeProjectScripts(finalCatalog, callerOnly);
    expect(limited.hasUnapproved).toBe(true);
    expect(limited.catalog.screens.get(sourcePath)?.events.map(({ event }) => event)).toEqual(["Up"]);
    const limitedSource = limited.catalog.modules.get(eventPath)?.source;
    if (!limitedSource) throw new Error("Missing independently safe handler.");
    const limitedExports = await exportedFixture(limitedSource, runtime);
    expect(limitedExports.Deifinu_Down_1).toBeUndefined();
    expect(limitedExports.Deifinu_Tapped_1).toBeUndefined();
    await invokeFixture(limitedExports, "Deifinu_Up_1");
    expect(traces).toEqual(["Up"]);
    expect(writes).toEqual([]);
  });
});
