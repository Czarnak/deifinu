import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ScriptCatalog, ScriptModule } from "../src/scripts/scriptCatalog";
import {
  projectScriptTrustHash, projectScriptTrustStore, readProjectScriptReview, saveProjectScriptReview,
} from "../src/scripts/projectScriptReview";
import { desktopScriptTrustStore } from "../src/scripts/scriptTrust";

const screenPath = "Demo/Screens/Main.screen.hmi.yml";
const eventPath = `source/${screenPath.replace(/\.hmi\.yml$/u, ".VirtualEventModule.hmi.js")}`;
const faceplatePath = "faceplates/Test-1.0.json";
const faceplateModulePath = faceplatePath + "#scripts";
const source = "export function Run() { return 1; }";

function moduleOf(id: string, kind: ScriptModule["kind"], body = source): ScriptModule {
  return { id, path: id, kind, source: body, imports: [], api: [], functions: new Map([["Run", body]]) };
}

function fixture(): ScriptCatalog {
  const module = moduleOf(eventPath, "event");
  const faceplateModule = moduleOf(faceplateModulePath, "faceplate");
  const event = {
    itemId: "1",
    itemPath: ["Main", "Layer_0", "Launch"],
    event: "Tapped",
    functionName: "Run",
    moduleId: module.id,
    source,
  };
  return {
    modules: new Map([[module.id, module], [faceplateModule.id, faceplateModule]]),
    screens: new Map([[screenPath, {
      eventModule: module,
      events: [event, { ...event, event: "Up" }],
      dynamizations: [{
        itemId: "2", itemPath: ["Main", "Layer_0", "Lamp"], property: "BackColor", propertyPath: ["BackColor"],
        functionName: "Run", moduleId: module.id, trigger: { kind: "automatic", staticTags: ["Running", "Fault"] },
      }],
    }]]),
    faceplates: new Map([[faceplatePath, {
      module: faceplateModule, rootItemId: "root", events: [],
      dynamizations: [{
        itemId: "element-a", itemPath: ["Test", "Flag"], property: "Visible", propertyPath: ["Visible"],
        functionName: "Run", moduleId: faceplateModule.id, trigger: { kind: "tag", tags: ["A", "B"] },
      }],
    }]]),
    globals: new Map(), diagnostics: [], roleNames: [],
    apiInventory: { scripts: [], totals: [], willStopBySource: new Map() },
  };
}

beforeEach(() => {
  const storage = new Map<string, string>();
  vi.stubGlobal("localStorage", {
    getItem: (key: string) => storage.get(key) ?? null,
    setItem: (key: string, value: string) => { storage.set(key, value); },
  });
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("project script consent", () => {
  it("uses a canonical digest for module and screen map order", async () => {
    const first = fixture();
    const screen = first.screens.get(screenPath)!;
    const anotherPath = "Demo/Screens/Another.screen.hmi.yml";
    const withSecondScreen = { ...first, screens: new Map([...first.screens, [anotherPath, screen]]) };
    const reordered: ScriptCatalog = {
      ...withSecondScreen,
      modules: new Map([...withSecondScreen.modules].reverse()),
      screens: new Map([...withSecondScreen.screens].reverse()),
    };

    const digest = await projectScriptTrustHash(withSecondScreen);
    expect(digest).toMatch(/^[a-f0-9]{64}$/u);
    expect(await projectScriptTrustHash(reordered)).toBe(digest);
  });

  it("requires review when handlers, dynamizations, or their runtime trigger data change order", async () => {
    const base = fixture();
    const initial = base.screens.get(screenPath)!;
    const runFirst = "export function First() { return 1; }";
    const runSecond = "export function Second() { return 2; }";
    const module = {
      ...moduleOf(eventPath, "event", [runFirst, runSecond].join("\n")),
      functions: new Map([["First", runFirst], ["Second", runSecond]]),
    };
    const rootHandler = { ...initial.events[0]!, itemId: "root", itemPath: ["Main"], event: "Loaded" };
    const firstDynamic = initial.dynamizations[0]!;
    const screen = {
      ...initial, eventModule: module,
      events: [
        { ...rootHandler, functionName: "First", source: runFirst },
        { ...rootHandler, functionName: "Second", source: runSecond },
      ],
      dynamizations: [
        { ...firstDynamic, functionName: "First", source: runFirst, trigger: { kind: "tag" as const, tags: ["A", "B"] } },
        { ...firstDynamic, functionName: "Second", source: runSecond },
      ],
    };
    const first = { ...base, modules: new Map([...base.modules, [eventPath, module]]), screens: new Map([[screenPath, screen]]) };
    const digest = await projectScriptTrustHash(first);
    saveProjectScriptReview("ordered wiring", first);
    const variants = [
      { ...screen, events: [...screen.events].reverse() },
      { ...screen, dynamizations: [...screen.dynamizations].reverse() },
      { ...screen, dynamizations: [
        { ...screen.dynamizations[0]!, trigger: { kind: "tag" as const, tags: ["B", "A"] } },
        screen.dynamizations[1]!,
      ] },
    ];
    for (const variant of variants) {
      const current = { ...first, screens: new Map([[screenPath, variant]]) };
      expect(await projectScriptTrustHash(current)).not.toBe(digest);
      expect(readProjectScriptReview("ordered wiring", current).map(({ path }) => path)).toEqual([
        `${screenPath} (script bindings)`,
      ]);
    }
  });

  it("invalidates digest when identical source is attached to a different target or trigger", async () => {
    const first = fixture();
    const screen = first.screens.get(screenPath)!;
    const firstDynamic = screen.dynamizations[0]!;
    const changed: ScriptCatalog = {
      ...first,
      screens: new Map([[screenPath, { ...screen, dynamizations: [
        { ...firstDynamic, trigger: { kind: "cyclic", cycle: "T200ms" } },
      ] }]]),
    };

    const switchedTrigger = await projectScriptTrustHash(changed);
    expect(switchedTrigger).not.toBe(await projectScriptTrustHash(first));
    const moved = { ...changed, screens: new Map([[screenPath, { ...changed.screens.get(screenPath)!,
      dynamizations: [{ ...firstDynamic, itemId: "other", trigger: { kind: "cyclic" as const, cycle: "T200ms" } }],
    }]]) };
    expect(await projectScriptTrustHash(moved)).not.toBe(switchedTrigger);
    const retyped = { ...first, screens: new Map([[screenPath, { ...screen,
      events: [{ ...screen.events[0]!, itemType: "HmiButton" }, ...screen.events.slice(1)],
    }]]) };
    expect(await projectScriptTrustHash(retyped)).not.toBe(await projectScriptTrustHash(first));
    const rebound = { ...first, modules: new Map(first.modules) };
    rebound.modules.set(eventPath, { ...rebound.modules.get(eventPath)!, id: "different-module" });
    expect(await projectScriptTrustHash(rebound)).not.toBe(await projectScriptTrustHash(first));
  });

  it("shows source additions, removals, script edits, and changed attachment wiring", () => {
    const first = fixture();
    const nextSource = "export function Run() { return 2; }";
    const added = moduleOf("source/Demo/Scripts/Extra.hmi.js", "global");
    const screen = first.screens.get(screenPath)!;
    const changed: ScriptCatalog = {
      ...first,
      modules: new Map([
        [eventPath, moduleOf(eventPath, "event", nextSource)], [added.id, added],
      ]),
      screens: new Map([[screenPath, { ...screen, events: [{ ...screen.events[0]!, event: "Down" }],
        dynamizations: screen.dynamizations,
      }]]),
      faceplates: new Map(),
    };
    saveProjectScriptReview("project", first);

    const changes = readProjectScriptReview("project", changed);
    expect(changes).toContainEqual({ path: eventPath, before: source, after: nextSource });
    expect(changes).toContainEqual({ path: added.path, after: source });
    expect(changes).toContainEqual({ path: faceplateModulePath, before: source });
    const screenWiring = changes.find(({ path }) => path === `${screenPath} (script bindings)`);
    expect(screenWiring?.before).toContain('"event": "Tapped"');
    expect(screenWiring?.after).toContain('"event": "Down"');
    const faceplateWiring = changes.find(({ path }) => path === `${faceplatePath} (script bindings)`);
    expect(faceplateWiring?.before).toContain('"itemId": "element-a"');
    expect(faceplateWiring?.after).toBeUndefined();
    expect(readProjectScriptReview("other project", first).find(({ path }) => path === eventPath)).toEqual({ path: eventPath, after: source });
    saveProjectScriptReview("project", changed);
    expect(readProjectScriptReview("project", changed)).toEqual([]);
  });

  it("separates project decisions from the baseline, other projects and archive trust", () => {
    const hash = "script-fingerprint";
    const first = projectScriptTrustStore("project:A");
    const second = projectScriptTrustStore("project:B");
    saveProjectScriptReview("project:A", fixture());
    desktopScriptTrustStore.write(hash, "allow");
    expect(first.read(hash)).toBeUndefined();
    expect(second.read(hash)).toBeUndefined();
    first.write(hash, "deny");
    expect(projectScriptTrustStore("project:A").read(hash)).toBe("deny");
    expect(second.read(hash)).toBeUndefined();
    expect(desktopScriptTrustStore.read(hash)).toBe("allow");
  });
});
