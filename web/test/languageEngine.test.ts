import { describe, expect, it } from "vitest";
import { LanguageEngine, dependencyProblems, overlayProject } from "../src/language/engine";
import { answer } from "../src/language/intelligence";
import type { ProjectFacts } from "../src/language/contracts";

const base: ProjectFacts = {
  device: "a", screens: [], tags: [], partial: [],
  modules: [
    { name: "Motor", path: "A/Motor.hmi.yml", source: "export function old() {}" },
    { name: "Relay", path: "A/Relay.hmi.yml", source: "import * as m from 'Motor'; export { m };" },
  ],
};
const input = (text: string) => ({ kind: "global" as const, path: "A/Test.hmi.yml", text, original: "" });
const engine = new LanguageEngine();
const caller = input("import * as m from 'Motor'; m.old();");
function issues(facts: ProjectFacts, script = caller) {
  const c = engine.context(script, facts, {});
  return c.service.getSemanticDiagnostics(c.fileName).map(d => d.code);
}
describe("isolated JS language service", () => {
  it("isolates a Core draft from Tools at the same path, even while Tools itself has edits", () => {
    const path = "source/A/Scripts/Core.hmi.yml";
    const tools = { name: "Tools", path, source: "export function original() {}" };
    const core = { name: "Core", path, draftId: "new:1", source: "export function pending() {}" };
    const project = { ...base, modules: [tools] };
    const text = 'import * as t from "Tools"; t.original();';
    const caller = { ...input(text), path: "source/A/Scripts/Caller.hmi.yml" };
    const file = engine.context(caller, project, {}).dependencies.get("Tools")!.fileName!;
    for (const overlays of [[core], [core, { ...tools, draftId: path, source: tools.source + "\nexport const edited = 1;" }]]) {
      const facts = overlayProject(project, overlays);
      const active = engine.context({ ...input(core.source), path, kind: "new", draftId: core.draftId }, facts, {});
      expect(active.fileName).not.toBe(file);
      expect(active.file.text).toContain("pending");
      expect(active.program.getSourceFile(file)?.text).toContain("original");
      const activeSuggestions = (text: string, offset = text.length) => answer(engine.context({
        ...input(text), path, kind: "new", draftId: core.draftId,
      }, facts, {}), "complete", offset, true).suggestions;
      expect(activeSuggestions("orig")?.find(s => s.label === "original")?.changes[0]?.insert).toContain('from "Tools"');
      const from = 'import * as t from "To";';
      expect(activeSuggestions(from, from.indexOf('";'))?.map(s => s.label)).toContain("Tools");
      const context = engine.context(caller, facts, {});
      expect(context.dependencies.get("Tools")?.fileName).toBe(file);
      const names = answer(context, "complete", text.indexOf("original"), true).suggestions?.map(s => s.label);
      expect(names).toContain("original");
      expect(names).not.toContain("pending");
      expect(names?.includes("edited")).toBe(overlays.length > 1);
      expect(answer(context, "definition", text.indexOf("original") + 2, true).destinations?.[0])
        .toMatchObject({ name: "original", path });
      const suggestions = (prefix: string) => answer(engine.context({ ...caller, text: prefix }, facts, {}),
        "complete", prefix.length, true).suggestions;
      expect(suggestions("orig")?.find(s => s.label === "original")?.changes[0]?.insert).toContain('from "Tools"');
      expect(suggestions("pend")?.some(s => s.label === "pending")).toBeFalsy();
    }
  });

  it("keeps the same virtual module identities on edits and switches", () => {
    const first = engine.context(caller, base, {});
    const motor = first.dependencies.get("Motor")!.fileName!;
    const active = engine.context({ ...input(base.modules[0]!.source!), path: base.modules[0]!.path }, base, {});
    expect(active.fileName).toBe(motor);
    const edit = overlayProject(base, [{ ...base.modules[0]!, source: "export const test = true;", draftId: "A/Motor.hmi.yml" }]);
    expect(engine.context(caller, edit, {}).dependencies.get("Motor")?.fileName).toBe(motor);
  });
  it("rebinds transitive dependencies as drafts change, fail and revert", () => {
    const changed = overlayProject(base, [{ ...base.modules[0]!, source: "export function current() {}", draftId: "A/Motor.hmi.yml" }]);
    expect(issues(base)).not.toContain(2339);
    expect(issues(changed)).toContain(2339);
    const relay = input("import * as r from 'Relay'; r.m.old();");
    expect(dependencyProblems(engine.context(relay, changed, {}))).toMatchObject([{ id: "project.draft" }]);
    const broken = overlayProject(base, [{ ...base.modules[0]!, source: "export(", draftId: "A/Motor.hmi.yml" }]);
    expect(dependencyProblems(engine.context(relay, broken, {})).some(p => p.id === "project.import")).toBe(true);
    expect(issues(base)).not.toContain(2339);
    expect(issues(changed, input("const x = 1; x();"))).toContain(2349);
  });
  it("rejects ambiguous bindings and drops modules across device changes", () => {
    expect(engine.context(caller, { ...base, modules: [...base.modules, { ...base.modules[0]!, path: "A/bis.yml" }] },
      {}).dependencies.get("Motor")?.state).toBe("ambiguous");
    expect(issues(base)).not.toContain(2307);
    expect(issues({ ...base, device: "B", modules: [] })).toContain(2307);
    expect(issues(base)).not.toContain(2307);
  });
  it("isolates conflicting new names and reserved paths without hiding existing modules", () => {
    const project = { ...base, modulePaths: ["A/Broken.hmi.yml", "A/Missing.hmi.js"] };
    for (const [name, path] of [["motor", "A/other.hmi.yml"], ["Alias", "A/MOTOR.hmi.yml"],
      ["broken", "A/broken.hmi.yml"], ["missing", "A/missing.hmi.yml"]] as const) {
      const facts = overlayProject(project, [{ name, path, source: "export const speed = 0;", draftId: "new:1" }]);
      expect(facts.modules).toEqual(base.modules);
      expect(issues(facts)).toEqual([]);
    }
  });
  it("rejects ambiguous same-device applied names before offering imports", () => {
    const other = { name: "motor", path: "A/other.hmi.yml", source: "export const speed = 0;" };
    const facts = { ...base, modules: [...base.modules, other] };
    const context = engine.context(caller, facts, {});
    expect(context.dependencies.get("Motor")?.state).toBe("ambiguous");
    expect([...context.modules.values()].map(m => m.name)).toEqual(["Relay"]);
    expect(issues(base, input("import * as m from 'motor'; m.old();"))).toContain(2307);
  });
  it("keeps module scope, ignores suppression directives and excludes implicit browser and node APIs", () => {
    const facts = { ...base, modules: [{ name: "A", path: "A.hmi.yml", source: "const leaked = 3;" }] };
    for (const directive of ["nocheck", "ignore", "expect-error"]) {
      const script = input("// @ts-" + directive + "\nleaked(); document.title; process.cwd();");
      const c = engine.context(script, facts, {});
      expect(c.service.getSemanticDiagnostics(c.fileName).filter(d => d.code === 2304 || d.code === 2584 ||
        d.code === 2580 || d.code === 2591).length).toBeGreaterThanOrEqual(3);
      expect(c.document.toVisible(c.file.text.indexOf("leaked()"))).toBe(script.text.indexOf("leaked()"));
      expect(c.program.getSourceFiles().some(s => s.fileName.includes("lib.dom"))).toBe(false);
    }
    expect(issues(base, input("const x = [1,2].at(0); Promise.resolve(x);"))).toEqual([]);
  });
  it("does not execute or follow arbitrary imports and references in project text", () => {
    const hostile = input('/// <reference path="/app.ts" />\nimport "https://example.invalid/x"; throw new Error("never");');
    const c = engine.context(hostile, base, {});
    expect(c.dependencies.get("https://example.invalid/x")?.state).toBe("missing");
    expect(c.program.getSourceFile("/app.ts")).toBeUndefined();
  });
});
