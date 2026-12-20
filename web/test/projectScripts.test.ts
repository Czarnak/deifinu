import { describe, expect, it } from "vitest";
import { projectVciScreen } from "../src/editor/projection";
import { authorizeProjectScripts, recordAuthoredProjectScript } from "../src/editor/projectScripts";
import { editScreen, type ScreenEditOperation, type ScreenSourceFiles } from "../src/editor/screenEdits";
import type { Bundle } from "../src/generated/types";
import { compileScriptFactory } from "../src/scripts/compileScriptFactory";
import { readScriptCatalog } from "../src/scripts/scriptCatalog";
import { memoryEntries, readExampleJson } from "./helpers";

const sourcePath = "Station/Panel/Screens/Pump.screen.hmi.yml";
const stem = "source/Station/Panel/Screens/Pump.screen";
const eventPath = stem + ".VirtualEventModule.hmi.js";
const triggerPath = stem + ".VirtualTriggerModule.hmi.js";
const detachedPath = "source/Station/Panel/Screens/Detached.screen.VirtualEventModule.hmi.js";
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
  const manifest: Bundle = { ...base, contents: { ...base.contents, sources: [...entries.keys()], resources: [] } };
  return readScriptCatalog(manifest, [projectVciScreen({ sourcePath, source: files.source })], new Map(), entries);
}

function authored(operation: ScreenEditOperation, files: ScreenSourceFiles = { source }): ScreenSourceFiles {
  const result = editScreen({ ...files, batch: { screen: "Pump", operations: [operation] } });
  expect(result.diagnostics).toEqual([]);
  return result;
}

async function exportedFixture(source: string, runtime: object): Promise<Readonly<Record<string, unknown>>> {
  const compiled: unknown = await import(/* @vite-ignore */ `data:text/javascript,${encodeURIComponent(compileScriptFactory(source))}`);
  const { default: createExports } = compiled as { default: (...args: unknown[]) => Readonly<Record<string, unknown>> };
  return createExports(undefined, undefined, runtime);
}

async function invokeFixture(exports: Readonly<Record<string, unknown>>, name: string): Promise<void> {
  const handler = exports[name];
  if (typeof handler !== "function") throw new Error(`Fixture export ${name} is unavailable.`);
  await Promise.resolve(Reflect.apply(handler, undefined, []) as unknown);
}

describe("editable project script provenance", () => {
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
