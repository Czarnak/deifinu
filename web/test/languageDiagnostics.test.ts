import { describe, expect, it } from "vitest";
import type { BindingContext, ProjectFacts } from "../src/language/contracts";
import { diagnostics } from "../src/language/diagnostics";
import { dependencyProblems, LanguageEngine } from "../src/language/engine";
import { answer } from "../src/language/intelligence";
import { enabledRules, filterProblems, rules } from "../src/language/rules";

const engine = new LanguageEngine();
const project: ProjectFacts = {
  device: "Panel", partial: [],
  tags: [
    { name: "Run", type: "Bool", jsType: "boolean" },
    { name: "Duplicate" }, { name: "Duplicate" },
    { name: "Speed", type: "Byte", jsType: "number", min: 0, max: 255 },
    { name: "Counter", type: "LInt", jsType: "number", precision: 64 },
    { name: "Tank.Rpm", type: "DInt", jsType: "number" },
    { name: "Values", lower: 1, upper: 3, jsType: "array" },
    { name: "Values[1]", jsType: "number" },
  ],
  screens: [{ name: "Main", members: [{ name: "Pump", type: "HmiRectangle" }] }],
  modules: [{ name: "Motor", path: "source/Panel/Scripts/Motor.hmi.yml", source: "export function start() {}" }],
};

function inspect(text: string, area: "event" | "global" | "property" = "event", facts = project,
  binding: BindingContext = { screen: "Main", item: "Pump", itemType: "HmiRectangle", returnType: "boolean", automatic: true }) {
  const context = engine.context({
    kind: area, path: area === "global" ? "source/Panel/Scripts/Caller.hmi.yml" : "Panel/Screens/Main.screen.hmi.yml",
    binding: area === "property" ? "Visible" : "Tapped", item: "Pump", layer: "L",
    original: "", text,
  }, facts, area === "global" ? {} : binding);
  return [...dependencyProblems(context), ...diagnostics(context)];
}

describe("advisory rule registry", () => {
  it("controls profiles and per-rule overrides without filtering mandatory diagnostics", () => {
    expect(new Set(rules.map(rule => rule.id)).size).toBe(rules.length);
    for (const rule of rules) {
      expect(rule.applies && rule.description && rule.incorrect && rule.corrected).toBeTruthy();
      expect(rule.severity).not.toBe("error");
      expect(enabledRules("essential").has(rule.id)).toBe(rule.profile === "essential");
      expect(enabledRules("recommended").has(rule.id)).toBe(rule.profile !== "strict");
      expect(enabledRules("strict").has(rule.id)).toBe(true);
    }
    const problems = inspect("const speed = 1; speed();");
    expect(problems.map(p => p.id)).toEqual(["js.call"]);
    const mandatory = { ...problems[0]!, id: "syntax", severity: "error" as const };
    expect(filterProblems([mandatory, ...problems], "strict", { syntax: false, "js.call": false })).toEqual([mandatory]);
    expect(enabledRules("essential", { "quality.shadow": true }).has("quality.shadow")).toBe(true);
  });

  it("keeps all displayed incorrect and corrected samples executable as regression fixtures", () => {
    for (const rule of rules) {
      const area = rule.origin === "Property" || rule.id === "tags.feedback" ? "property"
        : ["project.export", "project.import", "project.draft", "api.context"].includes(rule.id) ? "global" : "event";
      const sample = rule.id === "tags.timing"
        ? { ...project, family: "PcRuntime", engineeringVersion: "V21.1" } : project;
      const bad = inspect(rule.incorrect, area, rule.id === "project.draft"
        ? { ...sample, modules: [{ ...project.modules[0]!, draftId: "unsaved" }] } : sample);
      const good = inspect(rule.corrected, area, sample);
      expect(bad.map(d => d.id), rule.id).toContain(rule.id);
      expect(good.map(d => d.id), rule.id).not.toContain(rule.id);
      expect([...bad, ...good].some(d => d.severity === "error"), rule.id).toBe(false);
    }
  });
});

describe("scopes and contracts", () => {
  it("resolves a known method in a condition and limits a quick fix to its visible end", () => {
    const code = '// 👷\nconst tag = Tags("Run"); if (tag.Read) { tag.Write(); }';
    const finding = inspect(code).find(d => d.id === "quality.method")!;
    expect(code.slice(finding.from, finding.to)).toBe("tag.Read");
    expect(finding.fixes?.[0]?.changes).toEqual([{ from: finding.to, to: finding.to, insert: "()" }]);
    expect(inspect('const tag = Tags("Run"); [1].map(() => tag.Read()); const cb = tag.Read; cb();'))
      .not.toContainEqual(expect.objectContaining({ id: "quality.method" }));
    expect(inspect('const Tags = name => ({Read: false}); if (Tags("Missing").Read) {}')
      .filter(d => d.origin === "Project" || d.origin === "Unified API" || d.id === "quality.method")).toEqual([]);
    expect(inspect('const fetch = () => 1; fetch(); // fetch("x")')).toEqual([]);
  });

  it("uses the reviewed declarations for fixes, hover, signatures, simulation and resource completion", () => {
    const text = [
      "class UnifiedTag {",
      "  /** Read the local value. */",
      "  Read(required) { return required; }",
      "}",
      "class UnifiedTagSet { Add(name) { return name; } }",
      "class UnifiedFileSystem { ReadFile() {} }",
      "const local = new UnifiedTag();",
      "if (local.Read) local.Read(1);",
      "local.Reed();",
      'new UnifiedTagSet().Add("Ru");',
      'Tags.CreateTagSet().Add("Ru");',
      "new UnifiedFileSystem().ReadFile();",
      'const live = Tags("Run"); if (live.Read) live.Read();',
    ].join("\n");
    const context = engine.context({ kind: "global", path: "source/Panel/Scripts/Test.hmi.yml", original: "", text }, project, {});
    const findings = diagnostics(context);
    const references = findings.filter(p => p.id === "quality.method");
    expect(references).toHaveLength(2);
    expect(references[0]?.fixes).toBeUndefined();
    expect(references[1]?.fixes?.[0]?.label).toBe("Call Read()");
    expect(findings.map(p => p.id)).toContain("js.member");
    expect(findings.some(p => p.origin === "Simulation" || p.origin === "Unified API")).toBe(false);
    const localHover = answer(context, "hover", text.indexOf("local.Read") + 7, true);
    expect(localHover.text).toContain("Read the local value.");
    const localSignature = answer(context, "signature", text.indexOf("Read(1)") + 5, true);
    expect(localSignature.text).toContain("Read the local value.");
    const realHover = answer(context, "hover", text.indexOf("live.Read") + 6, true);
    expect(realHover.text).toContain("Read the tag");
    const completion = (offset: number) => answer(context, "complete", offset, true).suggestions;
    expect(completion(text.indexOf('"Ru"') + 3)).toBeUndefined();
    expect(completion(text.lastIndexOf('"Ru"') + 3)?.map(item => item.label)).toContain("Run");
  });

  it("honors plain JS, optional, defaulted, rest and explicitly documented required additions", () => {
    function check(source: string) {
      const info = { ...project, modules: [{ ...project.modules[0]!, source }] };
      return inspect('import * as m from "Motor"; m.run(1, 2);', "global", info).map(d => d.id);
    }
    for (const args of ["a, b, c", "a, b, c = 1", "a, b, ...rest"]) {
      expect(check("export function run(" + args + ") {}")).not.toContain("js.call");
    }
    const doc = "/** @param {number} a\n * @param {number} b\n * @param {number} ";
    expect(check(doc + "c */\nexport function run(a, b, c) {}")).toContain("js.call");
    expect(check(doc + "[c] */\nexport function run(a, b, c) {}")).not.toContain("js.call");
    expect(inspect('const t = Tags("Speed"); t.Value = 12; t.Write();')).toEqual([]);
  });

  it("uses explicit declarations and project data without inferring absence from partial coverage", () => {
    const source = 'Tags("Rnu").Read();';
    const typo = inspect(source).find(d => d.id === "project.reference")!;
    expect(typo.fixes?.[0]?.changes).toEqual([{ from: 5, to: 10, insert: '"Run"' }]);
    const partial = inspect(source, "event", { ...project, partial: ["tags"] });
    expect(partial.find(d => d.id === "project.uncertain")?.message).toContain("Not found in this capture");
    expect(inspect('Tags("Run").Read();', "event", { ...project, tags: [...project.tags, project.tags[0]!] }))
      .toContainEqual(expect.objectContaining({ id: "project.uncertain" }));
    expect(inspect('Tags("Tank.Rpm").Read(); Screen.Items("Pump"); HMIRuntime.UI.SysFct.ChangeScreen("Main", "~");'))
      .not.toContainEqual(expect.objectContaining({ origin: "Project" }));
    expect(inspect('Tags("Values[4]").Read();')).toContainEqual(expect.objectContaining({ id: "project.range" }));
    expect(inspect('Tags("Values[1]").Read();')).not.toContainEqual(expect.objectContaining({ origin: "Project" }));
    expect(inspect('const id = "Maybe"; Tags(id).Read();')).not.toContainEqual(expect.objectContaining({ id: "project.reference" }));
  });

  it("preserves every tag index in read and write fixes and distinguishes sparse from invalid elements", () => {
    const tags = [...project.tags,
      { name: "Value[2]", jsType: "number" },
      { name: "Rows", lower: -2, upper: 0, jsType: "array" },
      { name: "Rows[-1].Cells", lower: 1, upper: 2, jsType: "array" },
      { name: "Rows[-1].Cells[1].Value", jsType: "number" },
      { name: "Rows[-1].Cell[2].Value", jsType: "number" },
      { name: "Unknown", length: 1, jsType: "array" },
      { name: "Unknown[1]" },
    ];
    for (const operation of ["Read()", "Write(5)"]) {
      function check(name: string, partial: string[] = []) {
        return inspect('Tags("' + name + '").' + operation + ";", "event", { ...project, tags, partial })
          .filter(problem => problem.origin === "Project");
      }
      expect(check("Values[1]")).toEqual([]);
      expect(check("Rows[-1].Cells[1].Value")).toEqual([]);
      for (const name of ["Values[2]", "Unknown[2]", "Rows[-2].Cells[1].Value", "Rows[-1].Cells[2].Value"]) {
        for (const partial of [[], ["tags"]]) {
          const [issue] = check(name, partial);
          expect(issue?.fixes, name).toBeUndefined();
          expect(issue?.id, name).toBe("project.uncertain");
        }
      }
      for (const name of ["Values[4]", "Rows[-3].Cells[1].Value", "Rows[-1].Cells[3].Value"]) {
        const [issue] = check(name, ["tags"]);
        expect(issue?.id, name).toBe("project.range");
        expect(issue?.fixes).toBeUndefined();
      }
      for (const name of ["Rows[-1].Cells[1].Valu", "rows[-1].cells[1].value"]) {
        const [issue] = check(name);
        expect(issue?.fixes?.[0]?.changes).toEqual([
          { from: 5, to: 7 + name.length, insert: '"Rows[-1].Cells[1].Value"' },
        ]);
      }
    }
  });

  it.each(["HMIRuntime.UI", "UI"])("checks the screen argument of %s popup calls without checking the instance name", (ui) => {
    const open = (screen: string) => ui + '.SysFct.OpenScreenInPopup("Instance", "' + screen + '", true, "", 0, 0, false);';
    const projectReferences = (source: string) => inspect(source).filter(problem => problem.origin === "Project");
    expect(projectReferences(open("Main"))).toEqual([]);
    const source = open("Missing");
    const [unknown] = projectReferences(source);
    expect(unknown?.id).toBe("project.reference");
    expect(source.slice(unknown!.from, unknown!.to)).toBe('"Missing"');
  });

  it("only offers explicit imports for an unambiguous in-scope export", () => {
    expect(inspect("start();").find(p => p.id === "js.name")?.fixes?.[0]?.addImport)
      .toEqual({ module: "Motor", alias: "module_Motor" });
    expect(inspect("function start() {} start();").some(p => p.fixes)).toBe(false);
    expect(inspect("start();", "property").find(p => p.id === "js.name")?.fixes).toBeUndefined();
  });

  it("distinguishes namespace exports from the members of values declared in project files", () => {
    const facts = {
      ...project, modules: [
        { name: "Caller", path: "source/Panel/Scripts/Caller.hmi.yml", source: "" },
        { ...project.modules[0]!, source: "export const state = {red: 0};" },
      ],
    };
    const code = [
      'import * as palette from "Motor";',
      "export function read() { const colors = {red: 0}; return colors.blue; }",
      "palette.state.blue;",
      "palette.missing;",
    ].join("\n");
    const issues = inspect(code, "global", facts);
    const names = (id: string) => issues.filter(issue => issue.id === id).map(p => code.slice(p.from, p.to));
    expect(names("js.member")).toEqual(["blue", "blue"]);
    expect(names("project.export")).toEqual(["missing"]);
  });

  it("recognizes function-owned state initialized in its own body without hiding misspellings", () => {
    const text = [
      "export function next() {",
      "  next.sequence = (next.sequence || 0) + 1;",
      "  return next.sequence;",
      "}",
      "export function other() {",
      "  { const other = {}; other.sequence = 4; }",
      "  return other.sequence;",
      "}",
      "export function typo() { typo.sequence = 1; return typo.sequnce; }",
    ].join("\n");
    const issues = inspect(text, "global");
    expect(issues.filter(p => p.id === "js.member").map(p => text.slice(p.from, p.to))).toEqual(["sequence", "sequnce"]);
    expect(issues.some(p => p.id === "project.export")).toBe(false);
  });

  it("reports Date getters on concatenated text, and accepts those on a Date", () => {
    const getters = ["getUTCFullYear", "getUTCMonth", "getUTCDate", "getUTCHours", "getUTCMinutes", "getUTCSeconds"];
    const check = (initializer: string) => {
      const code = [
        "export function parts(year, month, day) {",
        "let value; value = " + initializer + ";",
        "return [" + getters.map(getter => "value." + getter + "()").join(", ") + "];",
        "}",
      ].join("\n");
      return inspect(code, "global").filter(p => p.id === "js.member").map(p => code.slice(p.from, p.to));
    };
    expect(check('year + "-" + month + "-" + day')).toEqual(getters);
    expect(check("new Date(Date.UTC(year, month, day))")).toEqual([]);
  });

  it("counts concrete reads and writes in the current trigger scope only", () => {
    const has = (body: string, binding: BindingContext) =>
      inspect(body, "property", project, binding).some(p => p.id === "tags.feedback");
    const prefix = 'const h = Tags("Run"); ';
    const trigger = { triggers: ["Run"] };
    expect(has(prefix + "h.Write(false); return false;", trigger)).toBe(false);
    expect(has(prefix + 'h.Write(false); return Tags("Speed").Read();', trigger)).toBe(false);
    expect(has(prefix + "h.Write(false); function f() { return h.Read(); } return true;", trigger)).toBe(false);
    expect(has(prefix + "h.Write(false); return h.Read();", { triggers: ["Other"] })).toBe(false);
    expect(has(prefix + "h.Write(false); return h.Read();", {})).toBe(false);
    expect(has(prefix + "h.Write(false); return h.Read();", trigger)).toBe(true);
  });

  it("only identifies direct reads after a demonstrably non-waiting write", () => {
    const target = { ...project, family: "PcRuntime", engineeringVersion: "V21.1" };
    const timed = (body: string) => inspect('const h = Tags("Run"); ' + body, "event", target).some(p => p.id === "tags.timing");
    expect(timed("h.Write(true, 0); const latest = h.Read();")).toBe(true);
    expect(timed("h.Write(true, Tags.Enums.hmiWriteType.hmiWriteNoWait); h.Read();")).toBe(true);
    expect(timed("h.Write(true, HMIRuntime.Tags.Enums.hmiWriteType.hmiWriteWait); h.Read();")).toBe(false);
    expect(timed("h.Write(true, 1); return h.Read();")).toBe(false);
    expect(timed("h.Write(true, choose()); h.Read();")).toBe(false);
    expect(timed("h.Write(true); h.Read(choose());")).toBe(false);
    expect(timed("h.Write(true); pause(); h.Read();")).toBe(false);
    expect(timed('h.Write(true); Tags("Speed").Read();')).toBe(false);
  });

  it.each(["@ts-ignore", "@ts-expect-error", "@ts-nocheck"])("keeps analysis active with %s", (directive) => {
    const text = "// " + directive + "\nconst speed = 1; speed();";
    for (const kind of ["event", "global"] as const) {
      const problem = inspect(text, kind).find(d => d.id === "js.call")!;
      expect(text.slice(problem.from, problem.to)).toBe("speed");
    }
  });
});

describe("synchronous property normal completion", () => {
  it.each([
    ["function nested(){return true;}", "property.return"],
    ["if(item.Visible) return true;", "property.return"],
    ["return;", "property.return"],
    ["return undefined;", "property.type"],
    ['return item.Visible ? true : "no";', "property.type"],
    ["return Promise.resolve(true);", "property.async"],
    ['return Tags("Run").Read;', "quality.method"],
  ])("detects %s", (source, id) => {
    expect(inspect(source, "property").map(d => d.id)).toContain(id);
  });

  it.each([
    "return true;",
    "if (item.Visible) return true; else throw Error();",
    "switch (item.Visible) { case true: return false; default: return true; }",
    "try { return true; } catch (e) { throw e; }",
    "while (true) { if (item.Visible) return true; }",
    "function f(){ return 12; } return false;",
  ])("accepts all normal completion paths for %s", (source) => {
    expect(inspect(source, "property").filter(d => d.origin === "Property")).toEqual([]);
  });

  it("anchors a missing return to the header and fixes only a final compatible expression", () => {
    const property = (code: string) => inspect(code, "property").find(d => d.id === "property.return");
    const issue = property('// intent\nTags("Run").Read();');
    expect(issue?.target).toBe("header");
    expect(issue?.fixes?.[0]?.changes).toEqual([{ from: 10, to: 10, insert: "return " }]);
    expect(property('Tags("Run").Write(true);')?.fixes).toBeUndefined();
    expect(inspect('Tags("Run").Read();').some(d => d.origin === "Property")).toBe(false);
  });
});
