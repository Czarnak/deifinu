import ts from "typescript";
import type { AnalysisContext } from "./context";
import type { Edit, Fix, ModuleFact, Suggestion } from "./contracts";
import { bestMatches, quoteContent } from "./resourceHelp";

interface ExportedValue {
  module: ModuleFact;
  name: string;
  symbol: ts.Symbol;
  namespace: ts.Symbol;
}

function resolveAlias(ctx: AnalysisContext, symbol: ts.Symbol) {
  return symbol.flags & ts.SymbolFlags.Alias ? ctx.checker.getAliasedSymbol(symbol) : symbol;
}

function* exportsForDevice(ctx: AnalysisContext, requested?: string): Generator<ExportedValue> {
  const counts = new Map<string, number>();
  for (const entry of ctx.facts.modules) {
    const key = entry.name.toLowerCase();
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  for (const [fileName, module] of ctx.modules) {
    if (fileName === ctx.fileName || module.path === ctx.input.path || module.source === undefined ||
        counts.get(module.name.toLowerCase()) !== 1) continue;
    const file = ctx.program.getSourceFile(fileName);
    const namespace = file && ctx.checker.getSymbolAtLocation(file);
    // The engine omits syntactically invalid and unresolved documents from this map.
    if (!namespace) continue;
    for (const exported of ctx.checker.getExportsOfModule(namespace)) {
      const name = exported.name;
      if ((requested !== undefined && requested !== name) || name === "default" ||
          !/^[$_\p{ID_Start}][$\u200c\u200d\p{ID_Continue}]*$/u.test(name)) continue;
      const symbol = resolveAlias(ctx, exported);
      if (symbol.flags & ts.SymbolFlags.Value) yield { name, symbol, namespace, module };
    }
  }
}

function lookup(ctx: AnalysisContext, node: ts.Node, name: string) {
  return ctx.checker.resolveName(name, node, ts.SymbolFlags.Value | ts.SymbolFlags.Alias, false);
}

// Resolve each candidate at the actual insertion site inside the prospective
// function, including generated parameters and block-scoped declarations.
function reusableReference(ctx: AnalysisContext, node: ts.Node, value: ExportedValue) {
  for (const statement of ctx.file.statements) {
    if (!ts.isImportDeclaration(statement) || !ts.isStringLiteral(statement.moduleSpecifier) ||
        statement.moduleSpecifier.text !== value.module.name) continue;
    const bindings = statement.importClause?.namedBindings;
    if (!bindings) continue;
    for (const binding of ts.isNamespaceImport(bindings) ? [bindings] : bindings.elements) {
      const alias = ctx.checker.getSymbolAtLocation(binding.name);
      if (!alias || lookup(ctx, node, binding.name.text) !== alias) continue;
      const resolved = resolveAlias(ctx, alias);
      if (ts.isNamespaceImport(binding) && resolved === value.namespace) return binding.name.text + "." + value.name;
      if (ts.isImportSpecifier(binding) && resolved === value.symbol) return binding.name.text;
    }
  }
}

function namesInDocument(file: ts.SourceFile) {
  const identifiers = new Set<string>();
  const collect = (node: ts.Node) => {
    if (ts.isIdentifier(node)) identifiers.add(node.text);
    else node.forEachChild(collect);
  };
  collect(file);
  return identifiers;
}

function importEdit(ctx: AnalysisContext, value: ExportedValue, node: ts.Node,
  from: number, to: number, identifiers: Set<string>): (Edit & { addsImport: boolean }) | undefined {
  const existing = reusableReference(ctx, node, value);
  if (existing) {
    if (existing === value.name) return;
    return { changes: [{ from, to, insert: existing }], addsImport: false };
  }
  const module = value.module.name;
  if (ctx.input.kind === "property" || ctx.input.imports?.some(pending => pending.module === module)) return;
  const base = "module_" + module.replace(/[^$\p{ID_Continue}]/gu, "_");
  let alias = base;
  // Never capture an unrelated free reference, even in a retained handler.
  for (let suffix = 2; identifiers.has(alias) || lookup(ctx, node, alias); suffix++) alias = base + "_" + suffix;
  const insertion = { from, to, insert: alias + "." + value.name };
  if (ctx.input.kind === "event") return { changes: [insertion], addImport: { module, alias }, addsImport: true };
  const at = ctx.input.text.match(/^\uFEFF?(?:#![^\n]*\n)?/u)?.[0].length ?? 0;
  if (at > from) return;
  const line = "import * as " + alias + ' from "' + quoteContent(module, '"') + '";\n';
  const changes = at === from ? [{ ...insertion, insert: line + insertion.insert }]
    : [{ from: at, to: at, insert: line }, insertion];
  return { changes, addsImport: true };
}

function canInsert(ctx: AnalysisContext, node: ts.Node): boolean {
  if (ctx.input.kind === "property" || ctx.service.getSyntacticDiagnostics(ctx.fileName).length) return false;
  const parent = node.parent;
  if (!parent || !ts.isIdentifier(node)) return true;
  return !((ts.isPropertyAccessExpression(parent) || ts.isPropertyAssignment(parent) ||
    ts.isVariableDeclaration(parent) || ts.isParameter(parent) || ts.isFunctionDeclaration(parent) ||
    ts.isMethodDeclaration(parent)) && parent.name === node || ts.isShorthandPropertyAssignment(parent) ||
    ts.isImportSpecifier(parent) || ts.isExportSpecifier(parent) || ts.isBindingElement(parent));
}

export function importSuggestions(ctx: AnalysisContext, node: ts.Node, from: number, to: number,
  prefix: string, only?: string): Suggestion[] {
  if (!canInsert(ctx, node)) return [];
  // Rank before resolving insertion sites or materializing JSDoc for each export.
  const values = bestMatches([...exportsForDevice(ctx, only)], prefix);
  if (!values.length) return [];
  const results: Suggestion[] = [];
  const identifiers = namesInDocument(ctx.file);
  for (const value of values) {
    const candidate = importEdit(ctx, value, node, from, to, identifiers);
    if (!candidate) continue;
    const { addsImport, ...edit } = candidate;
    const doc = ts.displayPartsToString(value.symbol.getDocumentationComment(ctx.checker));
    results.push({
      ...edit, label: value.name, type: value.symbol.flags & ts.SymbolFlags.Function ? "function" : "variable",
      detail: (addsImport ? "Add import from " : "From ") + value.module.name +
        (value.module.draftId ? " · unapplied draft" : ""),
      ...(doc && { info: doc }),
    });
  }
  return results;
}

export function importFix(ctx: AnalysisContext, identifier: ts.Identifier): Fix | undefined {
  if (lookup(ctx, identifier, identifier.text)) return;
  const from = ctx.document.toVisible(identifier.getStart(ctx.file));
  const to = ctx.document.toVisible(identifier.end);
  if (from === undefined || to === undefined) return;
  const candidates = importSuggestions(ctx, identifier, from, to, identifier.text, identifier.text);
  const candidate = candidates[0];
  if (!candidate || candidates.length !== 1) return;
  return { ...candidate, label: candidate.detail + " · " + identifier.text };
}
