import ts from "typescript";
import type { AnalysisContext } from "./context";
import type { Answer, Destination, Query, Suggestion } from "./contracts";
import { importSuggestions } from "./importEdits";
import { jsDocSnippet, scriptSnippets } from "./languageSnippets";
import { bestMatches, hostName, moduleTarget, preview, resourceAnswer } from "./resourceHelp";
import { unifiedPathForType, unifiedReference } from "./unified";

export { importFix } from "./importEdits";

function nodeAt(file: ts.SourceFile, pos: number): ts.Node {
  let node: ts.Node = file;
  for (;;) {
    const next = node.forEachChild(child => child.pos <= pos && child.end >= pos ? child : undefined);
    if (!next) return node;
    node = next;
  }
}

function visibleSpan(ctx: AnalysisContext, span: ts.TextSpan) {
  const from = ctx.document.toVisible(span.start);
  const to = ctx.document.toVisible(span.start + span.length);
  if (from === undefined || to === undefined) return;
  return { from, to };
}

function api(ctx: AnalysisContext, node: ts.Node) {
  if (ts.isIdentifier(node) && ts.isPropertyAccessExpression(node.parent) && node.parent.name === node) node = node.parent;
  if (!ts.isExpression(node)) return;
  const path = hostName(ctx, node);
  const direct = path && unifiedReference(path);
  if (direct) return direct;
  if (ts.isPropertyAccessExpression(node)) {
    const type = ctx.checker.typeToString(ctx.checker.getTypeAtLocation(node.expression));
    const key = unifiedPathForType(type, node.name.text);
    return key ? unifiedReference(key) : undefined;
  }
}

function apiDetails(ctx: AnalysisContext, node: ts.Node) {
  const member = api(ctx, node);
  if (!member) return;
  const result = member.returns === "T" ? "the tag value" : member.returns;
  const access = member.access === "call" ? "Returns " + result : member.access === "read" ? "Read-only" : "Read and write";
  return [
    member.description, ...member.parameters.map(p => p.name + " · " + p.description),
    access, member.restrictions, member.contexts.join(", ") + " · " + member.version,
  ].filter(Boolean).join("\n");
}

function documentation(tags: readonly ts.JSDocTagInfo[] | undefined) {
  return tags?.map(tag => "@" + tag.name + " " + ts.displayPartsToString(tag.text)).join("\n");
}

function draftNote(ctx: AnalysisContext, pos: number) {
  for (const target of ctx.service.getDefinitionAtPosition(ctx.fileName, pos) ?? []) {
    const module = ctx.modules.get(target.fileName);
    if (target.fileName !== ctx.fileName && module?.draftId) return module.name + " · unapplied draft";
  }
}

function signature(ctx: AnalysisContext, pos: number): Answer {
  const help = ctx.service.getSignatureHelpItems(ctx.fileName, pos, { triggerReason: { kind: "invoked" } });
  const item = help?.items[help.selectedItemIndex];
  if (!help || !item) return {};
  const display = ts.displayPartsToString;
  const label = display(item.prefixDisplayParts) + item.parameters.map(p => display(p.displayParts))
    .join(display(item.separatorDisplayParts)) + display(item.suffixDisplayParts);
  const active = item.parameters[help.argumentIndex];
  const param = active && display(active.documentation);
  const callee = nodeAt(ctx.file, Math.max(0, help.applicableSpan.start - 1));
  const docs = apiDetails(ctx, callee) ?? [
    display(item.documentation), param && active.name + " · " + param,
    documentation(item.tags.filter(tag => tag.name !== "param")),
  ].filter(Boolean).join("\n");
  const text = [label, docs, draftNote(ctx, Math.max(0, callee.end - 1))].filter(Boolean).join("\n");
  return { text, ...visibleSpan(ctx, help.applicableSpan), activeParameter: help.argumentIndex };
}

function hover(ctx: AnalysisContext, node: ts.Node, pos: number): Answer {
  const quick = ctx.service.getQuickInfoAtPosition(ctx.fileName, pos);
  if (!quick) return {};
  const docs = apiDetails(ctx, node) ?? [ts.displayPartsToString(quick.documentation),
    documentation(quick.tags)].filter(Boolean).join("\n");
  const text = [ts.displayPartsToString(quick.displayParts), docs, draftNote(ctx, pos)].filter(Boolean).join("\n");
  return { text, ...visibleSpan(ctx, quick.textSpan) };
}

function destinations(ctx: AnalysisContext, pos: number): Destination[] {
  const targets: Destination[] = [];
  for (const info of ctx.service.getDefinitionAtPosition(ctx.fileName, pos) ?? []) {
    const { name, textSpan, fileName } = info;
    if (fileName !== ctx.fileName) {
      const module = ctx.modules.get(fileName);
      if (module) targets.push({ ...moduleTarget(module, textSpan.start, textSpan.start + textSpan.length), name });
      continue;
    }
    const span = visibleSpan(ctx, textSpan);
    if (span) targets.push({ name, ...span, preview: preview(ctx.input.text, span.from) });
    else targets.push({ name, from: 0, to: 0, readOnly: true, detail: "Retained module", preview: preview(ctx.file.text, textSpan.start) });
  }
  return targets;
}

function symbols(ctx: AnalysisContext): Destination[] {
  const items: Destination[] = [];
  function visit(tree: ts.NavigationTree) {
    if (tree.nameSpan) {
      const span = visibleSpan(ctx, tree.nameSpan);
      if (span) items.push({ name: tree.text, ...span, detail: tree.kind, preview: preview(ctx.input.text, span.from) });
    }
    tree.childItems?.forEach(visit);
  }
  visit(ctx.service.getNavigationTree(ctx.fileName));
  return items.sort((a, b) => a.from - b.from);
}

function completionType(kind: ts.ScriptElementKind) {
  switch (kind) {
    case ts.ScriptElementKind.memberFunctionElement: return "method";
    case ts.ScriptElementKind.functionElement: case ts.ScriptElementKind.localFunctionElement: return "function";
    case ts.ScriptElementKind.keyword: return "keyword";
    case ts.ScriptElementKind.memberVariableElement: return "property";
    case ts.ScriptElementKind.moduleElement: return "namespace";
    default: return "variable";
  }
}

function complete(ctx: AnalysisContext, node: ts.Node, pos: number, offset: number, explicit: boolean): Answer {
  const source = ctx.input.text;
  let from = offset;
  let to = offset;
  if (ts.isIdentifier(node) && node.getStart(ctx.file) <= pos) {
    from = ctx.document.toVisible(node.getStart(ctx.file)) ?? offset;
    to = ctx.document.toVisible(node.end) ?? offset;
  } else {
    while (from > 0 && ts.isIdentifierPart(source.charCodeAt(from - 1), ts.ScriptTarget.Latest)) from--;
    while (to < source.length && ts.isIdentifierPart(source.charCodeAt(to), ts.ScriptTarget.Latest)) to++;
  }
  const prefix = source.slice(from, offset);
  const entries = ctx.service.getCompletionsAtPosition(ctx.fileName, pos, { includeCompletionsForModuleExports: false });
  if (!entries || (!explicit && !prefix && !entries.isMemberCompletion)) return {};
  const candidates: { name: string; suggestion: Suggestion }[] = [];
  for (const entry of entries.entries) {
    if (entry.name === ctx.document.handler || entry.source || entry.kind === ts.ScriptElementKind.warning) continue;
    const insert = entry.insertText ?? entry.name;
    candidates.push({ name: entry.name, suggestion: {
      label: entry.name, type: completionType(entry.kind), detail: entry.kind,
      changes: [{ from, to, insert }],
    } });
  }
  if (!entries.isMemberCompletion) {
    for (const suggestion of [...scriptSnippets(ctx, node, from, to), ...importSuggestions(ctx, node, from, to, prefix)]) {
      candidates.push({ name: suggestion.label, suggestion });
    }
  }
  const preferred = (candidate: typeof candidates[number]) => candidate.suggestion.type === "snippet" ||
    ["Tags", "Screen", "HMIRuntime", "item"].includes(candidate.name);
  return { suggestions: bestMatches(candidates, prefix, preferred).map(candidate => candidate.suggestion), from, to };
}

/** All inbound and outbound positions belong to the visible editor, never the generated wrapper. */
export function answer(ctx: AnalysisContext, kind: Query, offset: number, explicit: boolean): Answer {
  if (offset < 0 || offset > ctx.input.text.length) return {};
  if (kind === "symbols") return { destinations: symbols(ctx) };
  const pos = ctx.document.toSource(offset);
  if (kind === "signature") return signature(ctx, pos);
  const node = nodeAt(ctx.file, pos);
  const resource = resourceAnswer(ctx, node, pos, kind);
  if (resource) return resource;
  if (kind === "definition") return { destinations: destinations(ctx, pos) };
  if (kind === "hover") return hover(ctx, node, pos);
  const doc = jsDocSnippet(ctx.input.text, offset);
  if (doc) return { suggestions: [doc], from: doc.changes[0]!.from, to: doc.changes[0]!.to };
  return complete(ctx, node, pos, offset, explicit);
}
