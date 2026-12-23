import { openAsBlob } from "node:fs";
import { readdir, readFile, stat } from "node:fs/promises";
import { join, relative, sep } from "node:path";
import ts from "typescript";
import { expect, it } from "vitest";
import { readBundle, type BundleEntry, type OpenedBundle } from "../src/bundle";
import { entriesFromArchive } from "../src/bundle/fromArchive";
import { projectObjects } from "../src/components/ProjectObjectTools";
import { editorScriptText } from "../src/editor/scriptSource";
import type { AnalysisContext } from "../src/language/context";
import type { Problem } from "../src/language/contracts";
import { diagnostics } from "../src/language/diagnostics";
import { dependencyProblems, LanguageEngine } from "../src/language/engine";
import { filterProblems, rules } from "../src/language/rules";
import { checkSyntax } from "../src/language/syntax";
import { localScript, scriptBindings } from "../src/scriptEditing/localScriptSeed";
import { contextFor, deviceFor, projectFacts } from "../src/scriptEditing/projectFacts";
import { initialDraft, type ScriptSeed } from "../src/scriptEditing/scriptDrafts";
import { syntaxInput } from "../src/scriptEditing/submission";

// Opt in with an absolute path to one known-valid local bundle directory or archive.
// Keep both success and failure output free of paths, identifiers, diagnostic messages and source.
const corpus = process.env.DEIFINU_LANGUAGE_CORPUS;

// Never interpolate the diagnostic text or an arbitrary AST identifier into the report.
const standard = new Set([
  "Date", "TimeSpan", "Math", "Boolean", "Number", "String", "Array", "Object", "JSON", "Promise", "Symbol",
  "Map", "Set", "RegExp", "Error", "BigInt", "Intl", "globalThis", "undefined", "number", "string", "boolean",
  "Tags", "Screen", "UI", "HMIRuntime", "Faceplate", "Scripts", "SysFct", "Enums", "UserManagement",
  "FileSystem", "OpenScreenInPopup", "ChangeScreen", "SetFocusOnElement", "ClosePopup", "LogOff", "SetLanguage",
  "Read", "Write", "Trace", "Add", "Remove", "Items", "Name", "Value", "Enabled", "Visible", "Text", "BackColor",
  "item", "x", "y", "trigger", "triggerDataSet", "value", "modifiers", "arguments",
  "getTime", "getHours", "getMinutes", "getSeconds", "toLocaleString", "toString", "toISOString",
  "length", "includes", "toFixed", "padStart", "split", "push", "find", "indexOf", "replaceAll",
]);
function standardName(name: string) {
  return standard.has(name) ? name : "other";
}

function category(context: AnalysisContext, finding: Problem) {
  const { file, checker, document } = context;
  const pos = document.toSource(finding.from);
  let node: ts.Node = file;
  for (;;) {
    const child: ts.Node | undefined = ts.forEachChild(node, n => n.pos <= pos && pos < n.end ? n : undefined);
    if (!child) break;
    node = child;
  }
  const call = ts.findAncestor(node, ts.isCallExpression);
  const member = call && ts.isPropertyAccessExpression(call.expression) ? call.expression.name.text : "";
  const symbol = ts.isIdentifier(node) ? standardName(node.text) : "expression";
  switch (finding.id) {
    case "api.call": case "js.call": {
      const { message } = finding;
      const reason = /Expected .*argument/u.test(message) ? "arity" : /not callable/u.test(message) ? "non-callable"
        : /not assignable/u.test(message) ? "type mismatch" : "other";
      const type = standardName(checker.typeToString(checker.getBaseTypeOfLiteralType(checker.getTypeAtLocation(node))));
      return reason + " / " + standardName(member) + " / " + type;
    }
    case "project.export": case "js.member": case "api.unknown": {
      if (!node.parent || !ts.isPropertyAccessExpression(node.parent)) return symbol;
      const value = checker.getTypeAtLocation(node.parent.expression);
      const type = value.getSymbol();
      const receiver = type?.flags && type.flags & ts.SymbolFlags.Module ? "module" :
        standardName(type?.name ?? checker.typeToString(checker.getBaseTypeOfLiteralType(value)));
      return receiver + " / " + symbol;
    }
    case "quality.unused":
      return !node.parent ? "unresolved" : ts.isParameter(node.parent) ? "parameter"
        : ts.isVariableDeclaration(node.parent) ? "variable" : "other declaration";
    case "js.name": return symbol;
    case "property.type":
      return standardName(checker.typeToString(checker.getBaseTypeOfLiteralType(checker.getTypeAtLocation(node)))) +
        " / expected " + standardName(context.binding.returnType ?? "");
    case "project.range": return finding.message.includes("index") ? "array index" : "numeric write";
    case "project.uncertain": return finding.message.includes("Multiple") ? "ambiguous" : "partial inventory";
    case "simulation.gap": return symbol;
    default: return "all";
  }
}

async function entries(path: string): Promise<BundleEntry[]> {
  if ((await stat(path)).isFile()) return entriesFromArchive(await openAsBlob(path));
  const files = await readdir(path, { recursive: true, withFileTypes: true });
  return files.filter(file => file.isFile()).map(file => {
    const full = join(file.parentPath, file.name);
    return {
      path: relative(path, full).split(sep).join("/"),
      byteLength: async () => (await stat(full)).size,
      read: () => readFile(full, "utf8"),
      readBytes: async () => Uint8Array.from(await readFile(full)),
    };
  });
}

function* capturedBindings(bundle: OpenedBundle) {
  for (const screen of bundle.screens) {
    const programs = bundle.scriptCatalog.screens.get(screen.sourcePath);
    if (!programs) continue;
    const objects = new Map(projectObjects(screen).map(object => [object.node.id, object]));
    for (const binding of [...programs.events, ...programs.dynamizations]) {
      const object = objects.get(binding.itemId);
      if (!object || !binding.source) {
        yield undefined;
        continue;
      }
      const { events, properties } = scriptBindings(object.node.objectType);
      if ("event" in binding) {
        yield events.includes(binding.event) ? localScript(bundle, screen, object, "event", binding.event).seed : undefined;
      } else {
        yield binding.propertyPath.length === 1 && properties.includes(binding.property)
          ? localScript(bundle, screen, object, "property", binding.property).seed : undefined;
      }
    }
  }
}

async function review(bundle: OpenedBundle, engine: LanguageEngine) {
  const total = {
    modules: 0, events: 0, properties: 0, globals: 0, unsupportedOrReadOnly: 0,
    blocking: 0, invalidRanges: 0, mutatedSources: 0,
  };
  const names = new Set<string>(rules.map(rule => rule.id));
  const counts = new Map<string, number>();
  const check = async (seed: ScriptSeed) => {
    const draft = initialDraft(seed);
    const input = await syntaxInput(bundle, draft);
    const syntax = checkSyntax(input);
    if (syntax.problems.length) {
      total.blocking += syntax.problems.length;
      return;
    }
    const facts = await projectFacts(bundle, deviceFor(bundle, draft));
    const context = engine.context(input, facts, contextFor(bundle, draft), syntax.document);
    for (const finding of filterProblems([...dependencyProblems(context), ...diagnostics(context)], "recommended")) {
      const key = names.has(finding.id) ? finding.id + " / " + category(context, finding) : "unregistered";
      counts.set(key, (counts.get(key) ?? 0) + 1);
      if (finding.severity === "error") total.blocking++;
      if (finding.from < 0 || finding.from > finding.to || finding.to > draft.text.length) total.invalidRanges++;
    }
  };

  // Include retained event, trigger and faceplate modules even where there is no editable local binding.
  for (const module of bundle.scriptCatalog.modules.values()) {
    total.modules++;
    const original = module.source;
    const result = checkSyntax({ kind: "global", path: module.path, original, text: editorScriptText(original) });
    total.blocking += result.problems.length;
    if (result.document?.source !== original) total.mutatedSources++;
    if (module.kind === "global") {
      total.globals++;
      await check({ target: { kind: "global", path: module.path.replace(/\.js$/iu, ".yml") },
        source: original, label: "", version: original, readOnly: false });
    }
  }
  for (const seed of capturedBindings(bundle)) {
    if (!seed || seed.readOnly) {
      total.unsupportedOrReadOnly++;
      continue;
    }
    if (seed.target.kind === "event") total.events++;
    else total.properties++;
    await check(seed);
  }
  return { total, categories: Object.fromEntries([...counts].sort(([a], [b]) => a.localeCompare(b))) };
}

it.skipIf(!corpus)("checks captured scripts offline without executing or reporting project code", async () => {
  if (!corpus) throw new Error("Provide a reviewed bundle with DEIFINU_LANGUAGE_CORPUS.");
  const opened = await entries(corpus).then(readBundle).catch(() => undefined);
  if (!opened?.ok) throw new Error("The configured language corpus could not be opened.");
  const engine = new LanguageEngine();
  const { total, categories } = await review(opened.bundle, engine).finally(() => engine.dispose()).catch(() => {
    throw new Error("Could not analyze the configured language corpus.");
  });
  console.log("Language corpus coverage", total);
  console.log("Recommended findings by rule for manual review", categories);
  expect(total.modules).toBeGreaterThan(0);
  expect(total.events + total.properties + total.globals).toBeGreaterThan(0);
  expect(total.blocking).toBe(0);
  expect(total.invalidRanges).toBe(0);
  expect(total.mutatedSources).toBe(0);
}, 300_000);
