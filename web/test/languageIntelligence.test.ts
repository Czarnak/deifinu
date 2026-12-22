import { describe, expect, it } from "vitest";
import type { BindingContext, ModuleFact, ProjectFacts, Query, Resource } from "../src/language/contracts";
import { LanguageEngine } from "../src/language/engine";
import { answer } from "../src/language/intelligence";
import { bestMatches, quoteContent } from "../src/language/resourceHelp";
import type { SyntaxInput } from "../src/language/syntax";

const engine = new LanguageEngine();
const motor: ModuleFact = {
  name: "Motor", path: "source/Panel/Scripts/Motor.hmi.yml", draftId: "draft-1",
  source: "/** Start <img src='/example'>\n * @param {number} speed Rotation rate\n * @returns {boolean} Success\n */\n" +
    "export function notify(speed) { return speed > 0; }",
};
const project: ProjectFacts = {
  device: "Panel", modules: [motor], partial: [],
  tags: [
    { name: "PumpSpeed", type: "Int", jsType: "number" },
    { name: "PumpRunning", type: "Bool", jsType: "boolean", owner: "Pumps", description: "Started", connection: "PLC" },
    { name: "Pump's run", type: "Bool" }, { name: "Tank.Valid" }, { name: "TankTwo.Valid" },
  ],
  screens: [{ name: "Home", members: [{ name: "StartButton", type: "HmiButton" }] }],
};
const globalInput: SyntaxInput = {
  kind: "global", path: "source/Panel/Scripts/Caller.hmi.yml", text: "", original: "",
};
const event: SyntaxInput = {
  kind: "event", path: "Panel/Screens/Home.screen.hmi.yml", text: "", original: "",
  item: "StartButton", layer: "Layer_0", binding: "InputFinished",
};
const property: SyntaxInput = { ...event, kind: "property", binding: "Visible", returnType: "boolean" };

function query(marked: string, kind: Query = "complete", base = globalInput, facts = project, binding: BindingContext = {}) {
  const offset = marked.indexOf("|");
  const input = { ...base, text: marked.replace("|", "") };
  return answer(engine.context(input, facts, binding), kind, offset, true);
}

function completion(marked: string, label: string, base = globalInput, facts = project) {
  return query(marked, "complete", base, facts).suggestions?.find(s => s.label === label);
}

describe("worker-side Unified assistance", () => {
  it("ranks exact, prefix, segment, abbreviation and fuzzy matches at project scale", () => {
    const tags: Resource[] = Array.from({ length: 50_000 }, (_, i) => ({ name: "Motor_Running_" + i }));
    for (const name of ["alarm", "AuxRelay", "line_ar", "Armed", "AR"]) tags.push({ name });
    expect(bestMatches(tags, "aR").map(r => r.name)).toEqual(["AR", "Armed", "line_ar", "AuxRelay", "alarm"]);
    expect(bestMatches(tags, "motor")).toHaveLength(50);
    const result = query('return Tags("pump|").Read();', "complete", property, project, { returnType: "boolean" });
    expect(result.suggestions?.[0]).toMatchObject({ label: "PumpRunning", info: "Started" });
    expect(result.suggestions?.[0]?.detail).toContain("Pumps");
  });

  it("replaces a single literal, quotes the original spelling, and respects the owning screen", () => {
    const text = "Tags('pum|pbad');";
    const change = completion(text, "Pump's run")!.changes[0]!;
    expect(change).toEqual({ from: 6, to: 13, insert: "Pump\\'s run" });
    expect(quoteContent('a"b', '"')).toBe('a\\"b');
    expect(quoteContent("a" + "$" + "{name}", "\x60")).toBe("a\\" + "$" + "{name}");
    expect(query('Tags("Tank.|")').suggestions?.map(s => s.label)).toEqual(["Tank.Valid"]);
    expect(query('Screen.Items("St|")', "complete", event, project, { screen: "Home" }).suggestions?.[0]?.label).toBe("StartButton");
    expect(query('Screen.Items("St|")').suggestions).toHaveLength(0);
    expect(completion('HMIRuntime.UI.SysFct.ChangeScreen("Ho|", "~");', "Home")).toBeDefined();
    expect(completion('import * as m from "Mo|";', "Motor")).toBeDefined();
    expect(query('const text = "Pum|p";').suggestions).toBeUndefined();
    expect(query('function test(Tags) { Tags("Pum|p"); }').suggestions).toBeUndefined();
  });

  it("offers member and snippet completions and restricts templates to the current script kind", () => {
    expect(completion('Tags("PumpRunning").|', "Read")).toBeDefined();
    expect(completion('const active = Tags("PumpRunning").Read(); active.|', "valueOf")).toBeDefined();
    expect(completion("tagr|", "Tag read")?.snippet).toContain("Tags(");
    expect(completion("ret|", "Return property value", property)?.snippet).toContain("return ");
    expect(completion("exp|", "Export function", event)).toBeUndefined();
    expect(completion("exp|", "Export function")?.snippet).toContain("export function");
    const doc = completion("/**|\nexport function start(speed, state) {}", "JSDoc");
    expect(doc?.snippet).toContain(" speed ");
    expect(doc?.snippet).toContain(" state ");
    expect(completion("/**|", "JSDoc", property)).toBeUndefined();
  });

  it.each(["HMIRuntime.UI", "UI"])("uses only the screen argument of %s.SysFct.OpenScreenInPopup", ui => {
    const call = ui + ".SysFct.OpenScreenInPopup";
    expect(query(call + '("Ho|", "Home")').suggestions).toBeUndefined();
    expect(query(call + '("Ho|me", "Home")', "definition").destinations).toBeUndefined();
    expect(completion(call + '("MainPopup", "Ho|")', "Home")).toBeDefined();
    const destination = query(call + '("MainPopup", "Ho|me")', "definition").destinations?.[0];
    expect(destination).toMatchObject({ resource: "screen", name: "Home" });
  });

  it("reports signatures, plain-text JSDoc and navigable cross-draft definitions", () => {
    const prefix = 'import * as drive from "Motor";\n';
    const hover = query(prefix + "drive.no|tify(1);", "hover");
    expect(hover.text).toContain("<img src='/example'>");
    expect(hover.text).toContain("unapplied draft");
    const help = query(prefix + "drive.notify(|);", "signature");
    expect(help.text).toContain("Rotation rate");
    expect(help.text).toContain("boolean");
    expect(help.activeParameter).toBe(0);
    expect(query("function fn(a,b){} fn(Math.max(1,2), |);", "signature").activeParameter).toBe(1);
    const jump = query(prefix + "drive.no|tify(1);", "definition").destinations?.[0];
    expect(jump).toMatchObject({ name: "notify", draftId: motor.draftId, path: motor.path });
    expect(motor.source!.slice(jump!.from, jump!.to)).toBe("notify");
    const resources = query('Tags("PumpRu|nning")', "definition").destinations;
    expect(resources?.[0]).toMatchObject({ name: "PumpRunning", resource: "tag" });
    const symbols = query("function sample() {}|", "symbols", event).destinations;
    expect(symbols?.map(s => s.name)).toEqual(["sample"]);
    expect(symbols?.[0]?.from).toBe(9);
  });

  it("offers a verified namespace import without changing property bodies or other files", () => {
    const edit = completion("noti|", "notify");
    expect(edit?.detail).toContain("Add import from Motor");
    expect(edit?.changes).toEqual([{ from: 0, to: 4, insert: 'import * as module_Motor from "Motor";\nmodule_Motor.notify' }]);
    expect(completion("noti|", "notify", property)).toBeUndefined();
    const ambiguous = { ...project, modules: [motor, { ...motor, path: "other" }] };
    expect(completion("noti|", "notify", globalInput, ambiguous)).toBeUndefined();
    const broken = { ...project, modules: [{ ...motor, source: "export function notify(" }] };
    expect(completion("noti|", "notify", globalInput, broken)).toBeUndefined();
  });

  it("checks retained and pending aliases against generated parameters and nested lexical scopes", () => {
    const unsafe = { ...event, retained: 'import * as value from "Motor";' };
    const generated = completion("noti|", "notify", unsafe);
    expect(generated?.addImport).toEqual({ module: "Motor", alias: "module_Motor" });
    expect(generated?.changes[0]?.insert).toBe("module_Motor.notify");
    const accepted = { ...unsafe, imports: [generated!.addImport!] };
    const definition = query("module_Motor.no|tify(1);", "definition", accepted).destinations;
    expect(definition?.[0]).toMatchObject({ name: "notify", draftId: motor.draftId });
    expect(completion("noti|", "notify", unsafe)?.addImport).toEqual(generated?.addImport);
    const safe = { ...event, retained: 'import * as drive from "Motor";' };
    expect(completion("noti|", "notify", safe)?.changes[0]?.insert).toBe("drive.notify");
    const block = completion("{ const drive = 1, module_Motor = 2; noti|; }", "notify", safe);
    expect(block?.addImport).toEqual({ module: "Motor", alias: "module_Motor_2" });
    const pending = { ...event, imports: [{ module: "Motor", alias: "power" }] };
    expect(completion("noti|", "notify", pending)?.changes[0]?.insert).toBe("power.notify");
    expect(completion("{ const power = 2; noti|; }", "notify", pending)?.changes[0]?.insert).not.toBe("power.notify");
    expect(completion("if (noti|", "notify", unsafe)).toBeUndefined();
  });

  it("exposes only the latest unambiguous exports and resources in the active device", () => {
    const caller = 'import * as drive from "Motor";\ndrive.|';
    expect(completion(caller, "notify")).toBeDefined();
    const next = { ...project, modules: [{ ...motor, source: "export function changed() {}" }] };
    expect(completion(caller, "notify", globalInput, next)).toBeUndefined();
    expect(completion(caller, "changed", globalInput, next)).toBeDefined();
    expect(completion(caller, "notify")).toBeDefined();
    const other = { ...next, device: "Other", tags: [{ name: "OnlyOther" }] };
    expect(query('Tags("|")', "complete", globalInput, other).suggestions?.map(s => s.label)).toEqual(["OnlyOther"]);
  });
});
