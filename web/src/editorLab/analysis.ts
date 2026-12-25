import ts from "typescript";
import es5 from "typescript/lib/lib.es5.d.ts?raw";
import promise from "typescript/lib/lib.es2015.promise.d.ts?raw";
import decorators from "typescript/lib/lib.decorators.d.ts?raw";
import legacy from "typescript/lib/lib.decorators.legacy.d.ts?raw";
import type { Answer, Problem, Request, Suggestion, Surface } from "./contracts";
import { drives, sampleTag } from "./fixtureData";
import { unifiedPCV211, type AnalysisProfile } from "./profile";

const paths = {
  property: "/property.js", event: "/event.js", motor: "/MotorControl.js", caller: "/ProcessControl.js",
};
const hostPath = "/unified.d.ts";
const limit = 50;

function createProject(profile: AnalysisProfile) {
  const files = new Map<string, { text: string; version: number; snapshot: ts.IScriptSnapshot }>();
  const set = (path: string, text: string) => {
    const old = files.get(path);
    if (text !== old?.text) {
      files.set(path, { text, version: (old?.version ?? 0) + 1, snapshot: ts.ScriptSnapshot.fromString(text) });
    }
  };
  set("/lib.es5.d.ts", es5);
  set("/lib.es2015.promise.d.ts", promise);
  set("/lib.decorators.d.ts", decorators);
  set("/lib.decorators.legacy.d.ts", legacy);
  set(hostPath, profile.declarations);
  for (const { name, source } of drives) set("/" + name + ".js", source);
  const options: ts.CompilerOptions = {
    allowJs: true, checkJs: true, noEmit: true, noLib: true, types: [], skipLibCheck: true,
    noImplicitAny: false, strictNullChecks: true, noImplicitReturns: true, target: ts.ScriptTarget[profile.scriptTarget],
    module: ts.ModuleKind.ESNext, moduleResolution: ts.ModuleResolutionKind.Bundler,
    moduleDetection: ts.ModuleDetectionKind.Force,
  };
  // The host never delegates missing paths or imports to the file system, npm or the network.
  const service = ts.createLanguageService({
    getCompilationSettings: () => options,
    getCurrentDirectory: () => "/",
    getDefaultLibFileName: () => "/lib.es5.d.ts",
    getScriptFileNames: () => [...files.keys()],
    getScriptSnapshot: file => files.get(file)?.snapshot,
    getScriptVersion: file => String(files.get(file)?.version ?? 0),
    fileExists: file => files.has(file),
    readFile: file => files.get(file)?.text,
    resolveModuleNameLiterals: literals => literals.map(({ text }) => {
      const surface = profile.modules.get(text);
      return { resolvedModule: surface && { resolvedFileName: paths[surface], extension: ts.Extension.Js } };
    }),
  });
  return { set, service };
}

function tagArgument(service: ts.LanguageService, file: string, offset: number) {
  const program = service.getProgram();
  const source = program?.getSourceFile(file);
  if (!source || !program) return;
  let node: ts.Node = source;
  while (true) {
    const child = node.forEachChild(n => n.pos <= offset && n.end >= offset ? n : undefined);
    if (!child) break;
    node = child;
  }
  if (!ts.isStringLiteralLike(node) || !ts.isCallExpression(node.parent) || node.parent.arguments[0] !== node) return;
  const callee = node.parent.expression;
  if (!ts.isIdentifier(callee) || callee.text !== "Tags") return;
  const symbol = program.getTypeChecker().getSymbolAtLocation(callee);
  if (!symbol?.declarations?.some(decl => decl.getSourceFile().fileName === hostPath)) return;
  const from = node.getStart(source) + 1;
  const to = node.end - (node.isUnterminated ? 0 : 1);
  if (offset >= from && offset <= to) return { from, to, text: node.text };
}

function suggestions(service: ts.LanguageService, file: string, source: string, offset: number, start: number, tags: string[]) {
  const literal = tagArgument(service, file, start + offset);
  let from = offset;
  let to = offset;
  if (literal) {
    from = literal.from - start;
    to = literal.to - start;
  } else {
    while (from > 0 && ts.isIdentifierPart(source.charCodeAt(from - 1), ts.ScriptTarget.ES2020)) from--;
    while (to < source.length && ts.isIdentifierPart(source.charCodeAt(to), ts.ScriptTarget.ES2020)) to++;
  }
  const prefix = source.slice(from, offset).toLowerCase();
  const result: Suggestion[] = [];
  // Never ask the language service to materialize thousands of literal candidates just to trim them.
  if (literal) {
    for (const label of tags) {
      if (!label.toLowerCase().startsWith(prefix)) continue;
      const detail = label === "MotorSpeed" ? "Number tag" : "Boolean tag";
      result.push({ label, kind: "tag", from, to, insert: label, detail });
      if (result.length === limit) break;
    }
  } else {
    const entries = service.getCompletionsAtPosition(file, start + offset, {})?.entries ?? [];
    for (const { name, kind } of entries) {
      if (!name.toLowerCase().startsWith(prefix)) continue;
      const method = kind === ts.ScriptElementKind.memberFunctionElement;
      result.push({ label: name, kind: method ? "method" : "symbol", from, to, insert: name, detail: kind });
      if (result.length === limit) break;
    }
  }
  return result;
}

function diagnostics(service: ts.LanguageService, file: string, start: number, length: number): Problem[] {
  const syntax = service.getSyntacticDiagnostics(file);
  const findings = syntax.length ? syntax : service.getSemanticDiagnostics(file);
  const visible = (position: number) => Math.min(length, Math.max(0, position - start));
  return findings.map(d => {
    const position = d.start ?? start;
    return {
      from: visible(position), to: visible(position + (d.length ?? 0)), code: d.code,
      message: ts.flattenDiagnosticMessageText(d.messageText, "\n"),
    };
  });
}

export function createAnalysis(profile: AnalysisProfile = unifiedPCV211) {
  const { set, service } = createProject(profile);
  let tags: string[] = [];
  return ({ documents, kind, surface, offset, tagCount }: Request): Answer => {
    const began = performance.now();
    if (!Number.isInteger(tagCount) || tagCount < 2 || tagCount > 50_000) throw new RangeError("Invalid fixture size");
    if (tags.length !== tagCount) {
      tags = Array.from({ length: tagCount }, (_, index) => sampleTag(index));
      set("/tags.d.ts", 'type BooleanPump = "' + tags.filter(name => name !== "MotorSpeed").join('" | "') + '";');
    }
    const prefix = (key: Surface) => key === "event" || key === "property" ? profile.handlers[key] : "";
    for (const key of Object.keys(paths) as Surface[]) {
      const head = prefix(key);
      set(paths[key], head ? head + documents[key] + "\n}" : documents[key]);
    }
    const file = paths[surface];
    const source = documents[surface];
    const start = prefix(surface).length;
    const answer: Answer = { elapsed: 0 };
    if (kind === "diagnostics") {
      answer.problems = diagnostics(service, file, start, source.length);
      if (surface === "motor") {
        const broken = drives.filter(({ name }) => service.getSemanticDiagnostics("/" + name + ".js").length > 0);
        answer.fanOut = { checked: drives.length, broken: broken.length };
      }
    } else if (kind === "completion") {
      answer.suggestions = suggestions(service, file, source, offset, start, tags);
    } else {
      const tag = tagArgument(service, file, start + offset);
      if (tag && tags.includes(tag.text)) {
        const type = tag.text === "MotorSpeed" ? "DInt → number" : "Bool → boolean";
        answer.hover = { from: tag.from - start, to: tag.to - start, text: tag.text + " · " + type };
      } else {
        const info = service.getQuickInfoAtPosition(file, start + offset);
        if (info) {
          const from = info.textSpan.start - start;
          const text = [info.displayParts, info.documentation].map(ts.displayPartsToString).filter(Boolean).join("\n");
          answer.hover = { from, to: from + info.textSpan.length, text };
        }
      }
    }
    answer.elapsed = performance.now() - began;
    return answer;
  };
}
