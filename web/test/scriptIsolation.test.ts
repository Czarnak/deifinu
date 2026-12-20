import { describe, expect, it } from "vitest";
import type { ScriptModule } from "../src/scripts/scriptCatalog";
import { canIsolateScriptHandler, isolatableScriptHandlers } from "../src/scripts/scriptIsolation";

function moduleOf(declaration: string, context = "", registeredName = "Handler"): ScriptModule {
  return {
    id: "capture", path: "Example.screen.VirtualEventModule.hmi.js", kind: "event",
    source: [context, declaration].filter(Boolean).join("\n"),
    functions: new Map([[registeredName, declaration]]), imports: [], api: [],
  };
}

describe("isolated authored script handlers", () => {
  it("supports parameters, nested functions, block locals, and simulator APIs", () => {
    const handler = `
export async function Handler(item, triggerDataSet, defaultColor = Math.round(1.5)) {
  const { Value: scale = 3 } = triggerDataSet;
  var total = defaultColor;
  for (const [channel, count] of Object.entries({ red: 5 })) {
    if (channel === "red") total += count;
  }
  const rgb = (offset = total) => HMIRuntime.Math.RGB(offset * scale, 0, 0);
  const active = Tags("CapturedFlag").Read();
  item.BackColor = active ? rgb() : Number(0);
  return await Promise.resolve(item.BackColor);
}`.trim();
    expect(canIsolateScriptHandler(moduleOf(handler), "Handler")).toBe(true);
  });

  it("allows unrelated imports and original lexical declarations that do not shadow handler reads", () => {
    const handler = "export function Handler(item) { return Tags(item.Name).Read(); }";
    const context = [
      'import { lookup } from "CapturedModule";',
      "if (lookup) { const Tags = lookup; void Tags; }",
      "const value = lookup;",
    ].join("\n");
    expect(canIsolateScriptHandler(moduleOf(handler, context), "Handler")).toBe(true);
  });

  it("rejects direct, hoisted, and imported module bindings that shadow permitted globals", () => {
    const handler = "export function Handler(item) { return Math.abs(item.Value); }";
    for (const context of [
      "const Math = { abs: (value) => value };",
      "if (true) { var Math = { abs: (value) => value }; }",
      'import { arithmetic as Math } from "CapturedMath";',
      "export default class Math {}",
    ]) expect(canIsolateScriptHandler(moduleOf(handler, context), "Handler")).toBe(false);
    const locallyBound = "export function Handler(item, Math) { return Math.abs(item.Value); }";
    expect(canIsolateScriptHandler(moduleOf(locallyBound, "const Math = {};"), "Handler")).toBe(true);
  });

  it.each([
    ["export function Handler(item) { return format(item.Value); }", "function format(value) { return value; }"],
    ["export function Handler(item = makeItem()) { var makeItem = () => ({}); return item; }",
      'import { makeItem } from "CapturedItems";'],
    ["export function Handler(item) { const { [key]: value } = item; return value; }", 'const key = "Value";'],
    ["export function Handler(item) { if (item) { const value = 2; } return value; }", "const value = 4;"],
    ["export function Handler() { switch (value) { case 0: const value = 2; return value; } }", "const value = 4;"],
    ["export function Handler(item) { ({ value } = item); }", "let value;"],
    ["export function Handler() { return globalThis.Value; }", ""],
  ])("rejects dependencies in %s", (source, context) => {
    expect(canIsolateScriptHandler(moduleOf(source, context), "Handler")).toBe(false);
  });

  it("rejects dynamic imports, export aliases, and mismatched catalog bodies", () => {
    const dynamic = 'export async function Handler() { return await import("CapturedModule"); }';
    const alias = "function Other(item) { return item.Name; }";
    expect(canIsolateScriptHandler(moduleOf(dynamic), "Handler")).toBe(false);
    expect(canIsolateScriptHandler(moduleOf(alias, "export { Other as Handler };"), "Handler")).toBe(false);
    const original = moduleOf("export function Handler(item) { return item.Name; }");
    expect(canIsolateScriptHandler({
      ...original, functions: new Map([["Handler", "export function Handler(item) { return item.Value; }"]]),
    }, "Handler")).toBe(false);
  });

  it("prunes indirect callers of an approved sibling whose own dependency is not approved", () => {
    const functions = new Map([
      ["First", "export function First() { return Second(); }"],
      ["Second", "export function Second() { return Third(); }"],
      ["Third", "export function Third() { return Captured(); }"],
      ["Independent", "export function Independent() { return 7; }"],
    ]);
    const module: ScriptModule = {
      ...moduleOf(""), functions,
      source: ['import { Captured } from "Unapproved";', ...functions.values()].join("\n"),
      imports: ["Unapproved"],
    };
    expect([...isolatableScriptHandlers(module, new Set(functions.keys()))]).toEqual(["Independent"]);
    expect(canIsolateScriptHandler(module, "First")).toBe(false);
  });
});
