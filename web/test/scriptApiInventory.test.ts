import { parse } from "acorn";
import { describe, expect, it } from "vitest";
import type { ScriptApiContext } from "../src/scripts/scriptApi";
import { analyzeScriptApi, buildScriptApiInventory, serializeScriptApiInventory } from "../src/scripts/scriptApiInventory";
import type { ScriptModule } from "../src/scripts/scriptCatalog";

function analyze(source: string, context: ScriptApiContext = "screen") {
  return analyzeScriptApi(parse(source, { ecmaVersion: "latest", sourceType: "module" }), context);
}

function scriptModule(id: string, kind: ScriptModule["kind"], source: string): ScriptModule {
  const context = kind === "faceplate" || kind === "global" ? kind : "screen";
  return { id, kind, path: id, source, imports: [], functions: new Map(), api: analyze(source, context) };
}

describe("script API inventory", () => {
  it("flags only faceplate yields and reachable local helpers, not async declarations alone", () => {
    const scripts = analyze(`
      export async function Generated(item) { return item.Name; }
      export async function Direct() { await Promise.resolve(); }
      export async function Dispose(resource) { await using value = resource; return value; }
      async function walk(items) { for await (const item of items) return item; }
      export function Walk(items) { return walk(items); }
      export function CallsLocal() {
        const later = async () => await Promise.resolve();
        return later();
      }
      export function LeavesLocalUnused() {
        const later = async () => await Promise.resolve();
        return true;
      }
    `, "faceplate");
    const named = new Map(scripts.filter(({ exports }) => exports.length > 0).map((report) =>
      [report.functionName, report]));
    expect(named.get("Generated")?.willStop).toBe(false);
    expect(named.get("Direct")).toMatchObject({
      willStop: true, uses: [{ api: "await", classification: "gap", count: 1 }],
    });
    expect(named.get("Dispose")).toMatchObject({
      willStop: true, uses: [{ api: "await using", classification: "gap", count: 1 }],
    });
    expect(scripts.find(({ functionName }) => functionName === "walk")).toMatchObject({
      willStop: true, uses: [{ api: "for await", classification: "gap", count: 1 }],
    });
    expect(named.get("Walk")?.willStop).toBe(true);
    expect(named.get("CallsLocal")?.willStop).toBe(true);
    expect(named.get("LeavesLocalUnused")?.willStop).toBe(false);
  });

  it("only maps the handler's this receiver to the object model in a screen", () => {
    const [faceplate] = analyze(`
      export function Down() {
        this.Items("One").Text = "First";
        this.Properties.Caption;
        Faceplate.Items("Two").Text = "Second";
      }
    `, "faceplate");
    const [screen] = analyze('export function Down() { this.Items("One").Text = "First"; }', "screen");
    expect(faceplate?.uses).toEqual([
      { api: "Faceplate.Items", classification: "tier1", count: 1 },
      { api: "Faceplate.Items().Text", classification: "tier1", count: 1 },
    ]);
    expect(screen?.uses).toContainEqual({ api: "Screen.Items", classification: "tier1", count: 1 });
  });

  it("propagates await restrictions across called imports only for faceplate placements", () => {
    const helpers = scriptModule("global/helpers", "global", `
      export async function waitForValue() { await Promise.resolve(); }
      export async function immediate() { return 1; }
      export default function delegated() { return waitForValue(); }
    `);
    const bridge = scriptModule("global/bridge", "global", `
      import wait from "Helpers";
      export function through() { return wait(); }
    `);
    const faceplate = scriptModule("faceplate/synthetic", "faceplate", `
      import { through } from "Bridge";
      import * as Helpers from "Helpers";
      export function Suspends() {
        const alias = through;
        return alias();
      }
      export function ThroughNamespace() { return local(); }
      function local() { return Helpers["waitForValue"](); }
      export function Immediate() {
        const { immediate } = Helpers;
        return immediate();
      }
    `);
    const screen = scriptModule("screen/synthetic", "event", `
      import { through } from "Bridge";
      export function Suspends() { return through(); }
    `);
    const events = (moduleId: string, ...names: string[]) => names.map((functionName) => ({
      itemId: functionName, itemPath: [functionName], functionName, moduleId, event: "Down",
    }));
    const inventory = buildScriptApiInventory({
      screens: new Map([[screen.id, { events: events(screen.id, "Suspends"), dynamizations: [] }]]),
      faceplates: new Map([[faceplate.id, { rootItemId: "root",
        events: events(faceplate.id, "Suspends", "ThroughNamespace", "Immediate") }]]),
      globals: new Map([["Helpers", helpers], ["Bridge", bridge]]),
      modules: new Map([helpers, bridge, faceplate, screen].map((module) => [module.id, module])),
    });
    expect([...inventory.willStopBySource.get(faceplate.id) ?? []]).toEqual(["Suspends", "ThroughNamespace"]);
    expect(inventory.willStopBySource.has(screen.id)).toBe(false);
    expect(inventory.scripts.filter(({ moduleId }) => moduleId === helpers.id || moduleId === bridge.id)
      .every(({ willStop }) => !willStop)).toBe(true);
    expect(serializeScriptApiInventory(inventory)).not.toContain("Bridge");
  });

  it("includes async helpers called by a transitively imported module initializer", () => {
    const initializer = scriptModule("global/initializer", "global", `
      async function start() { await Promise.resolve(); }
      start();
    `);
    const bridge = {
      ...scriptModule("global/bridge", "global", 'import "Initializer";'), imports: ["Initializer"],
    };
    const faceplate = {
      ...scriptModule("faceplate/synthetic", "faceplate", 'import "Bridge"; export async function Down() {}'),
      imports: ["Bridge"],
    };
    const inventory = buildScriptApiInventory({
      screens: new Map(),
      faceplates: new Map([[faceplate.id, { rootItemId: "root", events: [{
        itemId: "button", itemPath: ["button"], functionName: "Down", moduleId: faceplate.id, event: "Down",
      }] }]]),
      globals: new Map([["Initializer", initializer], ["Bridge", bridge]]),
      modules: new Map([initializer, bridge, faceplate].map((module) => [module.id, module])),
    });
    expect(inventory.willStopBySource.get(faceplate.id)?.has("button")).toBe(true);
  });

  it("counts full chains, calls and assignments once with canonical aliases and accessor returns", () => {
    const scripts = analyze(`
      export function Down(item) {
        const runtime = HMIRuntime;
        const tag = runtime.Tags("PrivateTag");
        tag.Read();
        tag.Value++;
        item.Visible = true;
        this.Items.Item("PrivateButton").Text = "Private caption";
        UI?.SysFct?.ChangeScreen("Private screen");
      }
    `);

    expect(scripts).toHaveLength(1);
    expect(scripts[0]).toMatchObject({ functionName: "Down", exports: ["Down"], willStop: false });
    expect(scripts[0]?.uses).toEqual(expect.arrayContaining([
      { api: "Tags", classification: "tier1", count: 1 },
      { api: "Tags().Read", classification: "tier1", count: 1 },
      { api: "Tags().Value", classification: "tier1", count: 1 },
      { api: "Item.Visible", classification: "tier1", count: 1 },
      { api: "Screen.Items.Item", classification: "tier1", count: 1 },
      { api: "Screen.Items().Text", classification: "tier1", count: 1 },
      { api: "HMIRuntime.UI.SysFct.ChangeScreen", classification: "tier1", count: 1 },
    ]));
    expect(scripts[0]?.uses).toHaveLength(7);
  });

  it("counts terminal API reads without counting ordinary JS members on their values", () => {
    const [valid, invalid] = analyze(`
      export function Down(item) {
        const name = item.Name;
        HMIRuntime.Trace(name.slice(2));
        return item["Name"].slice(0, 1);
      }
      export function Broken(item) {
        return item.UnknownProperty.slice(2);
      }
    `);

    expect(valid?.uses).toEqual([
      { api: "HMIRuntime.Trace", classification: "tier1", count: 1 },
      { api: "Item.Name", classification: "tier1", count: 2 },
    ]);
    expect(valid?.willStop).toBe(false);
    expect(invalid?.uses).toEqual([{ api: "Item.*", classification: "unknown", count: 1 }]);
    expect(invalid?.willStop).toBe(true);
  });

  it("respects imported, parameter, block and hoisted variable shadowing", () => {
    const scripts = analyze(`
      import * as UI from "LocalUI";
      export function Down(item, HMIRuntime) {
        HMIRuntime.Trace("shadowed parameter");
        UI.SysFct.ChangeScreen("shadowed import");
        {
          Screen.Items("shadowed block");
          const Screen = {};
          const { item } = {};
          item.Visible = false;
        }
        { var Tags; }
        Tags("shadowed var").Read();
        item.Visible = true;
      }
    `);

    expect(scripts[0]?.uses).toEqual([{ api: "Item.Visible", classification: "tier1", count: 1 }]);
  });

  it("marks handlers that reach a helper gap without inflating the helper's direct call count", () => {
    const scripts = analyze(`
      function stopHere() { HMIRuntime.UI.SysFct.ChangeScreenAsync("Private screen"); }
      export function Down() { const helper = stopHere; const alias = helper; alias(); }
      export function Up() { HMIRuntime.Trace("Private message"); }
    `);

    expect(scripts).toMatchObject([
      { functionName: "stopHere", uses: [{ api: "HMIRuntime.UI.SysFct.ChangeScreenAsync", classification: "gap", count: 1 }] },
      { functionName: "Down", willStop: true, uses: [] },
      { functionName: "Up", willStop: false, uses: [{ api: "HMIRuntime.Trace", classification: "tier1", count: 1 }] },
    ]);
  });

  it("follows supported methods through immutable object and member aliases", () => {
    const [report] = analyze(`
      export function Down() {
        const { UI: { SysFct: { ChangeScreen: change } } } = HMIRuntime;
        const { Read: read } = Tags("PrivateTag");
        const trace = HMIRuntime.Trace;
        read(); change("Private screen"); trace("Private message");
      }
    `);

    expect(report?.uses).toEqual(expect.arrayContaining([
      { api: "HMIRuntime.Trace", classification: "tier1", count: 1 },
      { api: "HMIRuntime.UI.SysFct.ChangeScreen", classification: "tier1", count: 1 },
      { api: "Tags", classification: "tier1", count: 1 },
      { api: "Tags().Read", classification: "tier1", count: 1 },
    ]));
    expect(report?.uses).toHaveLength(4);
    expect(report?.willStop).toBe(false);
  });

  it("follows initialized let handles unless that lexical binding is reassigned", () => {
    const [report] = analyze(`
      export function Demo() {
        let unchanged = Tags.CreateTagSet(["PrivateTag"]);
        { let unchanged; unchanged = {}; }
        let reassigned = Tags.CreateTagSet(["PrivateOtherTag"]);
        [reassigned] = [{}];
        unchanged.Read();
        reassigned.Read();
      }
    `);

    expect(report?.uses).toEqual([
      { api: "Tags.CreateTagSet", classification: "tier1", count: 2 },
      { api: "Tags.CreateTagSet().Read", classification: "tier1", count: 1 },
    ]);
  });

  it("finds role names in literals and stable lexical aliases of HasUserRole arguments", () => {
    const [report] = analyze(`
      const topLevel = "Demo engineer";
      export function CheckRoles(dynamicValue) {
        const { HasUserRole: check } = HMIRuntime.UserManagement;
        const other = { HasUserRole() { return true; } };
        const alias = topLevel;
        let unchanged = "Demo operator";
        let reassigned = "Ignored original";
        reassigned = "Ignored replacement";
        HMIRuntime.UserManagement.HasUserRole("Demo visitor");
        check(alias);
        check(unchanged);
        check(\`Demo guest\`);
        check("Demo visitor");
        check("");
        check(reassigned);
        check(dynamicValue);
        other.HasUserRole("Not a runtime role");
        { const check = () => true; check("Not a runtime role either"); }
        { const alias = dynamicValue; check(alias); }
      }
    `);
    expect(report?.roleNames).toEqual(["Demo visitor", "Demo engineer", "Demo operator", "Demo guest"]);
  });

  it("retains known computed members but excludes arbitrary keys and arguments from downloads", () => {
    const [report] = analyze(`
      export function PrivateHandler() {
        HMIRuntime["Trace"]("Private message");
        HMIRuntime.FileSystem.ReadFile("private/path").then(() => true);
        HMIRuntime.UI.SysFct["PrivateComputedKey"]();
        HMIRuntime["UI.SysFct.ChangeScreen"]("Private destination");
        HMIRuntime.PrivateUnknownPath.PrivateCall();
        return Faceplate.Properties.PrivateInterfaceName;
      }
    `, "faceplate");
    expect(report?.uses).toEqual(expect.arrayContaining([
      { api: "HMIRuntime.Trace", classification: "tier1", count: 1 },
      { api: "HMIRuntime.FileSystem.ReadFile", classification: "not-simulated", count: 1 },
      { api: "HMIRuntime.UI.SysFct.*", classification: "gap", count: 1 },
      { api: "HMIRuntime.*", classification: "unknown", count: 2 },
      { api: "Faceplate.Properties.*", classification: "tier1", count: 1 },
    ]));
    expect(report?.uses).toHaveLength(5);
    const uses = report?.uses ?? [];
    const download = serializeScriptApiInventory({ totals: uses, willStopBySource: new Map(),
      scripts: [{ moduleId: "private/path", functionName: "PrivateHandler", targets: [], willStop: true, uses }] });
    expect(download).not.toMatch(/Private|private\//);
    expect(JSON.parse(download)).toEqual({ scripts: [uses.map(({ api, count }) => ({ api, count }))] });
  });
});
