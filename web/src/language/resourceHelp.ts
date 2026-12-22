import ts from "typescript";
import { canonicalScriptApiPath } from "../scripts/scriptApi";
import type { AnalysisContext } from "./context";
import type { Answer, Destination, ModuleFact, Query, Resource, Suggestion } from "./contracts";

// Keep a bounded number of candidates in each tier. Do not sort the project or
// serialize thousands of tag descriptions on every keystroke.
function rank(name: string, query: string): number {
  const lower = name.toLowerCase();
  if (lower === query) return 0;
  if (lower.startsWith(query)) return 1;
  if (query.length > lower.length || !lower.includes(query[0]!)) return -1;
  let abbreviation = 0;
  for (let i = 0; i < name.length; i++) {
    if (i !== 0 && !/[\s.:/_\-[\]]/u.test(name[i - 1]!) &&
        !(/[A-Z]/u.test(name[i]!) && /[a-z0-9]/u.test(name[i - 1]!))) continue;
    if (lower.startsWith(query, i)) return 2;
    if (lower[i] === query[abbreviation]) abbreviation++;
  }
  if (abbreviation === query.length) return 3;
  let i = 0;
  for (const ch of query) {
    const next = lower.indexOf(ch, i);
    if (next < 0) return -1;
    i = next + ch.length;
  }
  return 4;
}

export function bestMatches<T extends { name: string }>(items: readonly T[], prefix: string,
  preferred?: (item: T) => boolean): T[] {
  const query = prefix.toLowerCase();
  const buckets = Array.from({ length: 10 }, (): T[] => []);
  for (const item of items) {
    const tier = rank(item.name, query);
    if (tier === -1) continue;
    const matches = buckets[2 * tier + (preferred && !preferred(item) ? 1 : 0)]!;
    if (matches.length < 50) matches.push(item);
    if (!prefix && buckets[2]!.length === 50) break;
  }
  return buckets.flat().slice(0, 50);
}

export function quoteContent(name: string, quote: string): string {
  const escaped = JSON.stringify(name).slice(1, -1).replaceAll("\u2028", "\\u2028").replaceAll("\u2029", "\\u2029");
  if (quote === '"') return escaped;
  const single = escaped.replaceAll('\\"', '"').replaceAll(quote, "\\" + quote);
  return quote === "\x60" ? single.replaceAll("$" + "{", "\\$" + "{") : single;
}

function details(resource: Resource): string {
  return [resource.type, resource.jsType, resource.owner, resource.connection,
    resource.lower !== undefined && resource.upper !== undefined ? "[" + resource.lower + "…" + resource.upper + "]" : "",
    resource.min !== undefined && resource.max !== undefined ? resource.min + "…" + resource.max : "",
    resource.precision !== undefined ? "Precision " + resource.precision : ""].filter(Boolean).join(" · ");
}

type Category = "tag" | "screen" | "item" | "module";

export function hostName(ctx: AnalysisContext, expr: ts.Expression): string | undefined {
  if (ts.isPropertyAccessExpression(expr)) {
    const receiver = hostName(ctx, expr.expression);
    if (receiver) return receiver + "." + expr.name.text;
  }
  if (!ts.isIdentifier(expr)) return undefined;
  const symbol = ctx.checker.getSymbolAtLocation(expr);
  // A local variable called Tags, Screen or HMIRuntime is ordinary user code.
  if (symbol?.declarations?.some(decl => decl.getSourceFile().isDeclarationFile)) return expr.text;
}

function category(ctx: AnalysisContext, literal: ts.StringLiteralLike): Category | undefined {
  const parent = literal.parent;
  if ((ts.isImportDeclaration(parent) || ts.isExportDeclaration(parent)) && literal === parent.moduleSpecifier) return "module";
  const arg = ts.isArrayLiteralExpression(parent) ? parent : literal;
  const call = arg.parent;
  if (!ts.isCallExpression(call)) return;
  const raw = hostName(ctx, call.expression);
  const name = raw && canonicalScriptApiPath(raw);
  // The popup instance is an arbitrary name. Its screen is the next argument.
  if (name === "HMIRuntime.UI.SysFct.OpenScreenInPopup") {
    return call.arguments[1] === literal ? "screen" : undefined;
  }
  if (call.arguments[0] !== arg) return;
  if (!name && ts.isPropertyAccessExpression(call.expression)) {
    const type = ctx.checker.typeToString(ctx.checker.getTypeAtLocation(call.expression.expression));
    if (type === "UnifiedTagSet" && ["Add", "Remove", "Item"].includes(call.expression.name.text)) return "tag";
  }
  if (arg === parent) return name === "Tags.CreateTagSet" ? "tag" : undefined;
  switch (name) {
    case "Tags": case "Tags.Item": case "Tags.CreateTagSet": return "tag";
    case "Screen.Items": case "Screen.Items.Item": return "item";
    case "HMIRuntime.UI.SysFct.ChangeScreen": return "screen";
  }
}

function candidates(ctx: AnalysisContext, kind: Category): readonly Resource[] {
  if (kind === "tag") return ctx.facts.tags;
  if (kind === "screen") return ctx.facts.screens;
  if (kind === "module") return [...ctx.modules.values()].filter(m => m.path !== ctx.input.path)
    .map(m => ({ name: m.name, owner: m.path, type: m.draftId ? "Unapplied module" : "Module" }));
  const screens = ctx.facts.screens.filter(s => s.name === ctx.binding.screen || s.owner === ctx.input.path);
  return screens.length === 1 ? screens[0]?.members ?? [] : [];
}

export function moduleTarget(module: ModuleFact, from = 0, to = 0): Destination {
  return {
    name: module.name, path: module.path, from, to,
    ...(module.draftId && { draftId: module.draftId, detail: "Unapplied draft" }),
    ...(module.source && { preview: preview(module.source, from) }),
  };
}

export function preview(source: string, from: number) {
  const start = source.lastIndexOf("\n", from - 1) + 1;
  return source.slice(start, start + 900).split("\n", 6).join("\n");
}

// Consume strings even when no assistance applies so ordinary strings never
// receive global, project or snippet suggestions.
export function resourceAnswer(ctx: AnalysisContext, node: ts.Node, pos: number, kind: Query): Answer | undefined {
  if (!ts.isStringLiteralLike(node)) return;
  const start = node.getStart(ctx.file);
  const end = node.end - (node.isUnterminated ? 0 : 1);
  if (pos < start || pos > end) return;
  const categoryName = category(ctx, node);
  if (!categoryName) return {};
  const from = ctx.document.toVisible(start + 1);
  const to = ctx.document.toVisible(end);
  if (from === undefined || to === undefined) return {};
  const resources = candidates(ctx, categoryName);
  if (kind === "complete") {
    const quote = ctx.file.text[start]!;
    const scanner = ts.createScanner(ts.ScriptTarget.Latest, false, ts.LanguageVariant.Standard,
      ctx.file.text.slice(start, pos) + quote);
    scanner.scan();
    const prefix = pos > start ? scanner.getTokenValue() : "";
    const pathEnd = Math.max(prefix.lastIndexOf("."), prefix.lastIndexOf("["));
    const path = categoryName === "tag" && pathEnd >= 0 ? prefix.slice(0, pathEnd + 1).toLowerCase() : "";
    const items = path ? resources.filter(item => item.name.toLowerCase().startsWith(path)) : resources;
    const expected = categoryName === "tag" ? ctx.binding.returnType : undefined;
    const matches = bestMatches(items, prefix, expected ? r => r.jsType === expected : undefined);
    const suggestions: Suggestion[] = matches.map(item => ({
      label: item.name, type: categoryName === "module" ? "namespace" : "property",
      detail: details(item), ...(item.description && { info: item.description }),
      changes: [{ from, to, insert: quoteContent(item.name, quote) }],
    }));
    return { suggestions, from, to };
  }
  const matches = resources.filter(r => r.name.toLowerCase() === node.text.toLowerCase());
  if (!matches.length) return {};
  if (matches.length > 1) return { text: "Ambiguous " + categoryName + " · " + matches.length + " matches", from, to };
  const resource = matches[0]!;
  const text = [resource.name, details(resource), resource.description].filter(Boolean).join("\n");
  if (kind === "definition") {
    if (categoryName === "module") {
      const module = [...ctx.modules.values()].find(m => m.path === resource.owner);
      return { destinations: module ? [moduleTarget(module)] : [] };
    }
    return { destinations: [{ name: resource.name, resource: categoryName, detail: text, from, to }] };
  }
  return { text, from, to };
}
