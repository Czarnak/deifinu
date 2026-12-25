import ts from "typescript";
import { describe, expect, it } from "vitest";
import { itemCatalogue } from "../src/editor/catalogue";
import { itemEventParameters } from "../src/editor/scriptAssembly";
import type { ProjectFacts } from "../src/language/contracts";
import {
  itemType, unifiedApi, unifiedDeclarations, unifiedHandlerDoc, unifiedPathForType, unifiedReference,
} from "../src/language/unified";

const facts: ProjectFacts = {
  device: "PC", partial: [], modules: [],
  tags: [
    { name: "Run", type: "Bool", jsType: "boolean" },
    { name: "Tank", jsType: "object", members: [{ name: "Fill", jsType: "number" }] },
    { name: "Tank.Fill", jsType: "number" },
    { name: "Settings[-1].Unit", jsType: "string" },
    { name: "Duplicate", jsType: "boolean" }, { name: "duplicate", jsType: "number" },
  ],
  screens: [
    { name: "Main", members: [{ name: "Control", type: "HmiButton" }] },
    { name: "Other", members: [{ name: "Control", type: "HmiRectangle" }] },
  ],
};

function check(source: string, screen?: string, project = facts) {
  // Match the worker's JS module semantics, also checking the generated .d.ts itself.
  const options: ts.CompilerOptions = {
    noLib: true, noEmit: true, allowJs: true, checkJs: true, types: [],
    target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext, moduleResolution: ts.ModuleResolutionKind.Bundler,
    moduleDetection: ts.ModuleDetectionKind.Force,
  };
  const host = ts.createCompilerHost(options);
  const declarations = unifiedDeclarations(project, screen);
  const library = "interface Date {} interface Promise<T> {} interface Array<T> {} interface Number { toFixed(): string }";
  const files = new Map([
    ["unified.d.ts", declarations], ["lib.d.ts", library], ["script.js", source],
  ]);
  host.getCurrentDirectory = () => "";
  host.fileExists = name => files.has(name);
  host.readFile = name => files.get(name);
  host.getSourceFile = (name, language) => {
    const text = files.get(name);
    if (text !== undefined) return ts.createSourceFile(name, text, language, true);
  };
  const program = ts.createProgram([...files.keys()], options, host);
  expect(program.getSyntacticDiagnostics().map(d => d.messageText)).toEqual([]);
  expect(program.getSemanticDiagnostics(program.getSourceFile("unified.d.ts")).map(d => d.messageText)).toEqual([]);
  const script = program.getSourceFile("script.js")!;
  const checker = program.getTypeChecker();
  const types = new Map<string, string>();
  for (const statement of script.statements) {
    if (ts.isVariableStatement(statement)) {
      for (const decl of statement.declarationList.declarations) {
        types.set(decl.name.getText(), checker.typeToString(checker.getTypeAtLocation(decl.name)));
      }
    }
  }
  return { types, errors: program.getSemanticDiagnostics(script).map(d => d.code) };
}

describe("offline Unified contracts", () => {
  it("types exact literals, tag sets and structure members without guessing ambiguous or computed names", () => {
    const { types, errors } = check(`
      const run = HMIRuntime.Tags.Item("Run").Read();
      const level = Tags("Tank").Value.Fill;
      const unit = Tags("Settings[-1].Unit").Read();
      const tags = Tags.CreateTagSet(["Run", "Tank.Fill"]);
      tags.Read();
      const inSet = tags("Tank.Fill").Value;
      const duplicate = Tags("Duplicate").Read();
      const unknown = Tags("Other").Read();
      const key = run ? "Missing" : "Absent";
      const dynamic = Tags(key).Read();
      Tags("Run").Write();
      Tags("Run").Write(false, HMIRuntime.Tags.Enums.hmiWriteType.hmiWriteWait);
      Tags("Tank.Fill").Value = 2;
      tags.Write();
    `);
    expect(errors).toEqual([]);
    expect(Object.fromEntries(types)).toMatchObject({
      run: "boolean", level: "number", unit: "string", inSet: "number", duplicate: "any", unknown: "any", dynamic: "any",
    });
  });

  it("distinguishes known call, property and read-only errors and leaves local shadows alone", () => {
    const { errors } = check(`
      const value = Tags("Run");
      value.Read().toFixed();
      value.Write("yes");
      value.Name = "Pump";
      HMIRuntime.Trace();
      /** @param {(name: string) => { Write(value: string): void }} Tags */
      function shadow(Tags) { Tags("Run").Write("yes"); }
    `);
    expect(errors).toEqual([2339, 2345, 2540, 2554]);
  });

  it("selects screen items per binding and keeps globals independent of any one screen", () => {
    const source = 'const item = Screen.Items("Control"); const named = Screen.Items.Item("Control");';
    expect(check(source, "Main").types.get("item")).toBe("UnifiedButton");
    expect(check(source, "Other").types.get("named")).toBe("UnifiedRectangle");
    expect(check(source).types.get("item")).toBe("UnifiedItem");
    expect(itemType("HmiTextItem")).toBe("UnifiedText");
    expect(unifiedHandlerDoc("HmiRectangle", "Tapped")).toContain("@param {number} modifiers");
    expect(unifiedHandlerDoc("HmiIOField", "InputFinished")).toContain("@param {any} [value]");
    expect(unifiedHandlerDoc("HmiTextItem", "Text")).toContain("@param {UnifiedTriggerDataSet}");
  });

  it.each([
    ["Activated", []], ["Deactivated", []],
    ["KeyDown", ["{number} keyCode", "{number} modifiers"]],
    ["KeyUp", ["{number} keyCode", "{number} modifiers"]],
    ["ContextTapped", ["{number} x", "{number} y", "{number} modifiers", "{number} trigger"]],
    ["StateChanged", ["{boolean} isAlternate"]],
  ] as const)("documents %s as an event with its ordered Runtime arguments", (event, parameters) => {
    const doc = unifiedHandlerDoc(event === "StateChanged" ? "HmiToggleSwitch" : "HmiRectangle", event);
    expect(doc).not.toContain("triggerDataSet");
    expect(doc.match(/@param \{\w+\} \w+/gu)?.slice(1)).toEqual(parameters.map(p => "@param " + p));
  });

  it("uses the same parameter names for event authoring and the Runtime reference", () => {
    const names = new Set(Object.values(itemCatalogue).flatMap(type => type.events?.map(e => e.name) ?? []));
    for (const name of names) {
      const event = unifiedReference("Event." + name);
      expect(event?.contexts, name).toEqual(["event"]);
      expect(event?.parameters.map(p => p.name).join(", "), name).toBe(itemEventParameters(name));
    }
  });

  it("maps declared faceplate arguments without inserting untrusted declarations into comments", () => {
    const doc = unifiedHandlerDoc("HmiFaceplateContainer", "Pulse", [
      { name: "Code", type: "Int", isArray: false },
      { name: "Ready", type: "Bool", isArray: true },
      { name: "Label", type: "String", isArray: false },
      { name: "*/ injected", type: "Int", isArray: false },
      { name: "Other", type: "*/ injected", isArray: false },
    ]);
    expect(doc).toContain("@param {number} Code");
    expect(doc).toContain("@param {boolean[]} Ready");
    expect(doc).toContain("@param {string} Label");
    expect(doc).not.toContain("injected");
    expect(doc).not.toContain("triggerDataSet");
    expect(unifiedHandlerDoc("HmiFaceplateContainer", "Pulse", [])).not.toContain("triggerDataSet");
  });

  it("quotes project names and never inserts untrusted type expressions, labels or descriptions", () => {
    const name = 'x"\n}; declare const invented: number; //\u2028*/';
    const project = { ...facts, tags: [
      { name, jsType: "string", description: "*/ declare const invented: string" },
      { name: "Bogus", jsType: "number; } declare const injected: number; //" },
    ] };
    const { types, errors } = check("const value=Tags(" + JSON.stringify(name) + ").Read(); invented; injected;", undefined, project);
    expect(types.get("value")).toBe("string");
    expect(errors).toEqual([2304, 2304]);
    expect(itemType("*/ declare const injected: string")).toBe("UnifiedItem");
  });

  it("keeps simulator classifications and reviewed source metadata separate", () => {
    expect(new Set(unifiedApi.map(m => m.path)).size).toBe(unifiedApi.length);
    for (const member of unifiedApi) {
      expect(member.source).toMatch(/^https:\/\/docs\.tia\.siemens\.cloud\/r\/en-us\/v2/u);
      expect(member.description && member.returns && member.signature).toBeTruthy();
      expect(member.contexts.length).toBeGreaterThan(0);
    }
    expect(unifiedReference("Tags().Write")?.version).toBe("V21.1");
    expect(unifiedReference("Tag.Write")?.parameters.every(p => p.optional)).toBe(true);
    expect(unifiedReference("HMIRuntime.FileSystem.ReadFile")?.simulation).toBe("not-simulated");
    expect(unifiedReference("HMIRuntime.FileSystem.Unknown")).toBeUndefined();
    expect(unifiedPathForType("UnifiedTag<boolean>", "Read")).toBe("Tag.Read");
    expect(unifiedPathForType("UnifiedButton", "Visible")).toBe("Item.Visible");
  });
});
