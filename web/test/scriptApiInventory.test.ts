import { parse } from "acorn";
import { describe, expect, it } from "vitest";
import type { ScriptApiContext } from "../src/scripts/scriptApi";
import { analyzeScriptApi, serializeScriptApiInventory } from "../src/scripts/scriptApiInventory";

function analyze(source: string, context: ScriptApiContext = "screen") {
  return analyzeScriptApi(parse(source, { ecmaVersion: "latest", sourceType: "module" }), context);
}

describe("script API inventory", () => {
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
