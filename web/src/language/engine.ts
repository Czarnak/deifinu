import { parse, tokenizer, type Comment } from "acorn";
import ts from "typescript";
import type { AnalysisContext, Dependency } from "./context";
import type { BindingContext, ModuleFact, Problem, ProjectFacts } from "./contracts";
import { libraries } from "./libraries";
import { buildDocument, type ProspectiveDocument, type SyntaxInput } from "./syntax";
import { unifiedHandlerDoc, unifiedDeclarations } from "./unified";

const compilerOptions: ts.CompilerOptions = {
  allowJs: true, checkJs: true, noEmit: true, noLib: true, types: [], skipLibCheck: true,
  noUnusedLocals: true, noUnusedParameters: true, allowUnreachableCode: false,
  target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext, moduleResolution: ts.ModuleResolutionKind.Bundler,
  moduleDetection: ts.ModuleDetectionKind.Force,
};

// Mask directive tokens only in comments. Never alter the user's text, strings or source spans.
function checked(text: string) {
  if (!/@ts-|<reference\b/iu.test(text)) return text;
  const comments: Comment[] = [];
  try {
    const tokens = tokenizer(text, { ecmaVersion: "latest", sourceType: "module", onComment: comments });
    while (tokens.getToken().type.label !== "eof") { /* Collect comments up to a syntax error. */ }
  } catch { /* The grammar check remains authoritative. */ }
  let source = "", from = 0;
  for (const comment of comments) {
    source += text.slice(from, comment.start) + text.slice(comment.start, comment.end)
      .replace(/@ts-(?:nocheck|ignore|expect-error|check)\b|<reference\b/giu, token => " ".repeat(token.length));
    from = comment.end;
  }
  return source + text.slice(from);
}

export function overlayProject(project: ProjectFacts, drafts: readonly ModuleFact[]): ProjectFacts {
  if (!drafts.length || !project.device) return project;
  const paths = new Set(drafts.filter(d => d.path === d.draftId).map(d => d.path));
  return { ...project, modules: [...project.modules.filter(m => !paths.has(m.path)), ...drafts] };
}

function withItem(document: ProspectiveDocument, binding: BindingContext, input: SyntaxInput): ProspectiveDocument {
  if (!document.handler || !binding.itemType) return document;
  const before = document.source.slice(0, document.toSource(0));
  const position = before.lastIndexOf("export ");
  if (position < 0) return document;
  const annotation = unifiedHandlerDoc(binding.itemType, input.binding ?? "", input.interfaceParams);
  return {
    ...document, source: before.slice(0, position) + annotation + document.source.slice(position),
    toSource: offset => document.toSource(offset) + annotation.length,
    toVisible: offset => offset < position + annotation.length ? undefined : document.toVisible(offset - annotation.length),
  };
}

function moduleName(statement: ts.Statement) {
  if (!ts.isImportDeclaration(statement) && !ts.isExportDeclaration(statement)) return;
  const spec = statement.moduleSpecifier;
  return spec && ts.isStringLiteralLike(spec) ? spec : undefined;
}

function imports(program: ts.Program, file: ts.SourceFile, available: Map<string, Dependency>) {
  const found = new Map<string, Dependency>();
  const queue = [file];
  while (queue.length) {
    const source = queue.pop()!;
    for (const statement of source.statements) {
      const specifier = moduleName(statement);
      if (!specifier || found.has(specifier.text)) continue;
      const name = specifier.text;
      const dep = available.get(name);
      found.set(name, dep ?? { name, state: "missing" });
      const child = dep?.fileName && program.getSourceFile(dep.fileName);
      if (child) queue.push(child);
    }
  }
  return found;
}

interface VirtualFile {
  text: string;
  version: number;
  snapshot: ts.IScriptSnapshot;
}
interface Parsed { raw: string; source?: string }

export class LanguageEngine {
  private readonly files = new Map<string, VirtualFile>();
  private readonly names = new Map<string, string>();
  private serial = 0;
  private readonly parsed = new Map<string, Parsed>();
  private version = 0;
  private resolution = new Map<string, Dependency>();
  private declarations: { tags: ProjectFacts["tags"]; screens: ProjectFacts["screens"]; screen: string; text: string } | undefined;
  private readonly service: ts.LanguageService;

  constructor() {
    for (const [name, text] of Object.entries(libraries)) this.update("/" + name, text);
    this.service = ts.createLanguageService({
      getCompilationSettings: () => compilerOptions,
      getCurrentDirectory: () => "/",
      getDefaultLibFileName: () => "/lib.es2022.d.ts",
      getScriptFileNames: () => [...this.files.keys()],
      getScriptSnapshot: file => this.files.get(file)?.snapshot,
      getScriptVersion: file => String(this.files.get(file)?.version ?? 0),
      fileExists: file => this.files.has(file),
      readFile: file => this.files.get(file)?.text,
      resolveModuleNameLiterals: literals => literals.map(({ text }) => {
        const name = this.resolution.get(text)?.fileName;
        return { resolvedModule: name ? { resolvedFileName: name, extension: ts.Extension.Js } : undefined };
      }),
    });
  }

  private update(name: string, text: string) {
    if (this.files.get(name)?.text !== text) {
      this.files.set(name, { text, version: ++this.version, snapshot: ts.ScriptSnapshot.fromString(text) });
    }
  }

  private moduleFile(path: string) {
    let name = this.names.get(path);
    if (!name) this.names.set(path, name = "/module-" + ++this.serial + ".js");
    return name;
  }

  private moduleSource(module: ModuleFact) {
    const raw = module.source!;
    const prior = this.parsed.get(module.path);
    if (prior?.raw === raw) return prior.source;
    const entry: Parsed = { raw };
    try {
      parse(raw, { ecmaVersion: "latest", sourceType: "module" });
      entry.source = checked(raw.replace(/\r\n?/gu, "\n"));
    } catch { /* An incomplete dependency has no trustworthy exports. */ }
    this.parsed.set(module.path, entry);
    return entry.source;
  }

  context(input: SyntaxInput, facts: ProjectFacts, binding: BindingContext,
    prospective = buildDocument(input)): AnalysisContext {
    const document = withItem(prospective, binding, input);
    const screen = binding.screen ?? "";
    const { tags, screens } = facts;
    if (!this.declarations || this.declarations.tags !== tags || this.declarations.screens !== screens ||
      this.declarations.screen !== screen) {
      this.declarations = { tags, screens, screen, text: unifiedDeclarations(facts, binding.screen) };
      this.update("/unified.d.ts", this.declarations.text);
    }
    const available = new Map<string, Dependency>();
    const modules = new Map<string, ModuleFact>();
    const paths = new Set<string>();
    const globals = input.kind === "global" || input.kind === "new";
    const counts = new Map<string, number>();
    for (const { name } of facts.modules) {
      const key = name.toLowerCase();
      counts.set(key, (counts.get(key) ?? 0) + 1);
    }
    // Keep an editor switch from renumbering every file and evicting the whole TS program.
    // Unnamed or colliding new drafts still need their own isolated editing scope.
    const active = globals && facts.modules.find(m => m.path === input.path &&
      counts.get(m.name.toLowerCase()) === 1 && (input.kind === "global" || m.draftId !== undefined));
    const fileName = active ? this.moduleFile(active.path) : "/active.js";
    if (active) this.files.delete("/active.js");
    this.update(fileName, checked(document.source));
    for (const module of facts.modules) {
      paths.add(module.path);
      const { name } = module;
      if (counts.get(name.toLowerCase()) !== 1) {
        available.set(name, { name, state: "ambiguous" });
        continue;
      }
      const same = module === active;
      const source = same ? document.source : module.source === undefined ? undefined : this.moduleSource(module);
      const file = this.moduleFile(module.path);
      if (source === undefined) {
        available.set(name, { name, state: module.source === undefined ? "unavailable" : "broken", module });
      } else {
        const normalized = { ...module, source };
        available.set(name, { name, state: "resolved", fileName: file, module: normalized });
        modules.set(file, normalized);
        if (!same) this.update(file, source);
      }
    }
    for (const key of this.parsed.keys()) if (!paths.has(key)) this.parsed.delete(key);
    for (const key of this.names.keys()) if (!paths.has(key)) this.names.delete(key);
    for (const key of this.files.keys()) if (key.startsWith("/module-") && !modules.has(key)) this.files.delete(key);
    // Rebind existing importers when a previously unresolved draft becomes available or
    // a name disappears. Ordinary text edits keep the incremental program.
    if (available.size !== this.resolution.size || [...available].some(([name, dependency]) =>
      this.resolution.get(name)?.fileName !== dependency.fileName)) this.service.cleanupSemanticCache();
    this.resolution = available;
    const program = this.service.getProgram()!;
    const file = program.getSourceFile(fileName)!;
    return {
      service: this.service, program, checker: program.getTypeChecker(), file, fileName, input, document,
      facts, binding, dependencies: imports(program, file, available), modules,
    };
  }

  dispose() { this.service.dispose(); }
}

export function dependencyProblems(ctx: AnalysisContext): Problem[] {
  const problems: Problem[] = [];
  for (const { name, state, module, fileName } of ctx.dependencies.values()) {
    if (fileName === ctx.fileName || (state === "resolved" && !module?.draftId)) continue;
    const spec = ctx.file.statements.map(moduleName).find(s => s?.text === name);
    const from = spec && ctx.document.toVisible(spec.getStart(ctx.file));
    const to = spec && ctx.document.toVisible(spec.end);
    const uncertain = ctx.facts.partial.includes("modules") || state === "unavailable";
    const reason = state === "missing" ? (uncertain ? "not found in this capture" : "not found on this device") :
      state === "broken" ? "incomplete, so its exports cannot be checked" :
        state === "ambiguous" ? "ambiguous on this device" : "unavailable";
    problems.push({
      id: state === "resolved" ? "project.draft" : "project.import", origin: "Project",
      severity: state === "resolved" || uncertain ? "information" : "warning",
      from: from ?? 0, to: to ?? 0,
      target: from !== undefined ? "body" : ctx.input.imports?.some(i => i.module === name) ? "imports" : "module",
      message: state === "resolved" ? name + " is an unapplied draft. Apply it separately before relying on its changes." :
        (spec ? "Module " : "Indirect dependency ") + name + " is " + reason + ".",
    });
  }
  return problems;
}
