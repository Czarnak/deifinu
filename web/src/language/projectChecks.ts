import ts from "typescript";
import type { AnalysisContext } from "./context";
import type { Resource } from "./contracts";
import { Findings, spelling, ungroup } from "./findings";
import { profileFor } from "./profile";
import { quoteContent } from "./resourceHelp";
import { unifiedReference } from "./unified";
import { hostName, unifiedMemberPath } from "./unifiedSymbols";

type Capture = readonly Resource[];
type Lookup = { byName: ReadonlyMap<string, Resource | null>; longest: number };
const indexes = new WeakMap<Capture, Lookup>();

function index(resources: Capture): Lookup {
  const cached = indexes.get(resources);
  if (cached) return cached;
  const byName = new Map<string, Resource | null>();
  let longest = 0;
  for (const resource of resources) {
    const key = resource.name.toLowerCase();
    longest = Math.max(longest, key.length);
    byName.set(key, byName.has(key) ? null : resource);
  }
  const result = { byName, longest };
  indexes.set(resources, result);
  return result;
}

function numericValue(expr: ts.Expression) {
  const node = ungroup(expr);
  if (ts.isNumericLiteral(node)) return Number(node.text);
  if (ts.isPrefixUnaryExpression(node) && ts.isNumericLiteral(node.operand)) {
    if (node.operator === ts.SyntaxKind.MinusToken) return -Number(node.operand.text);
    if (node.operator === ts.SyntaxKind.PlusToken) return Number(node.operand.text);
  }
}

function outside(n: number, lower: number | undefined, upper: number | undefined) {
  return (lower !== undefined && n < lower) || (upper !== undefined && n > upper);
}

function checkWrite(findings: Findings, tag: Resource, expression: ts.Expression) {
  const value = numericValue(expression);
  if (value === undefined) return;
  if (outside(value, tag.min, tag.max)) {
    const limit = tag.max !== undefined && value > tag.max ? "maximum " + tag.max : "minimum " + tag.min;
    findings.report("project.range", expression, tag.name + " has a captured " + limit + ". Check the value before writing.");
  } else if (tag.precision === 64 && /int|word/iu.test(tag.type ?? "") && !Number.isSafeInteger(value)) {
    findings.report("project.precision", expression, "This number may lose precision before the " + tag.type + " write.");
  }
}

function exactTag(resources: Capture, expr: ts.Expression | undefined) {
  if (!expr || !ts.isStringLiteralLike(expr)) return;
  const entry = index(resources).byName.get(expr.text.toLowerCase());
  if (entry?.name === expr.text) return entry;
}

function directRead(call: ts.CallExpression) {
  let node: ts.Node = call;
  while (ts.isParenthesizedExpression(node.parent)) node = node.parent;
  const parent = node.parent;
  if (ts.isExpressionStatement(parent) || ts.isReturnStatement(parent)) return parent;
  if (ts.isVariableDeclaration(parent) && ts.isIdentifier(parent.name) && ts.isVariableDeclarationList(parent.parent)
    && parent.parent.declarations[0] === parent && ts.isVariableStatement(parent.parent.parent)) return parent.parent.parent;
}

function precedingWrite(call: ts.CallExpression, context: AnalysisContext) {
  if (call.arguments.some(arg => numericValue(arg) === undefined)) return;
  const statement = directRead(call);
  if (!statement || !(ts.isBlock(statement.parent) || ts.isSourceFile(statement.parent))) return;
  const statements = statement.parent.statements;
  const prior = statements[statements.indexOf(statement) - 1];
  if (!prior || !ts.isExpressionStatement(prior)) return;
  const expression = ungroup(prior.expression);
  if (!ts.isCallExpression(expression) || expression.questionDotToken || expression.arguments.some(ts.isSpreadElement)) return;
  const mode = expression.arguments[1];
  if (expression.arguments.length > 2) return;
  if (mode && numericValue(mode) !== 0) {
    const path = hostName(context, ungroup(mode));
    if (path !== "Tags.Enums.hmiWriteType.hmiWriteNoWait" && path !== "HMIRuntime.Tags.Enums.hmiWriteType.hmiWriteNoWait") return;
  }
  if (ts.isPropertyAccessExpression(expression.expression) && !expression.expression.questionDotToken &&
    expression.expression.name.text === "Write") {
    return expression.expression.expression;
  }
}

/** Project facts are already restricted to the active device. Resolve names by symbol before using them. */
export function projectChecks(findings: Findings) {
  const { context: ctx } = findings;
  const { checker, binding, facts } = ctx;
  const profile = profileFor(facts);
  const reads = new Set<Resource>();
  const writes = new Map<Resource, ts.Node>();
  const isTag = (path?: string) => path === "Tags" || path === "Tags.Item" || path === "HMIRuntime.Tags" ||
    path === "HMIRuntime.Tags.Item";

  function resolveTag(expression: ts.Expression, depth = 0): Resource | undefined {
    if (depth > 8) return;
    const expr = ungroup(expression);
    if (ts.isCallExpression(expr) && isTag(hostName(ctx, expr.expression))) return exactTag(facts.tags, expr.arguments[0]);
    if (!ts.isIdentifier(expr)) return;
    const decl = checker.getSymbolAtLocation(expr)?.valueDeclaration;
    if (decl && ts.isVariableDeclaration(decl) && ts.isIdentifier(decl.name) && decl.initializer &&
      ts.isVariableDeclarationList(decl.parent) && (decl.parent.flags & ts.NodeFlags.Const) &&
      decl.getSourceFile() === ctx.file && decl.end <= expr.pos) return resolveTag(decl.initializer, depth + 1);
  }

  function reference(kind: "tag" | "screen" | "item", entries: Capture, arg: ts.Expression) {
    if (!ts.isStringLiteralLike(arg)) {
      findings.report("project.dynamic", arg, "The " + kind + " name is computed. Its target cannot be checked here.");
      return;
    }
    const key = arg.text.toLowerCase();
    const { byName, longest } = index(entries);
    const entry = byName.get(key);
    if (entry?.name === arg.text) return;
    if (entry === null) {
      findings.report("project.uncertain", arg, "Multiple " + kind + "s match this name on the active device.");
      return;
    }
    let indexed = false;
    let indexedPrefix = "";
    if (kind === "tag" && !entry) {
      for (const match of key.matchAll(/\[(-?\d+(?:,-?\d+)*)\]/gu)) {
        indexed = true;
        if (match.index > longest) break;
        const base = byName.get(key.slice(0, match.index));
        if (base === undefined) continue;
        // A sparse element of a known array cannot be redirected to a similarly named array.
        indexedPrefix = key.slice(0, match.index + match[0].length);
        // A single captured pair of bounds does not describe a multidimensional index.
        if (match[1]!.includes(",")) continue;
        if (base && outside(Number(match[1]), base.lower, base.upper)) {
          findings.report("project.range", arg, "The index is outside the captured bounds of " + base.name + ".");
          return;
        }
      }
    }
    if (!entry && facts.partial.includes(kind === "tag" ? "tags" : "screens")) {
      findings.report("project.uncertain", arg, "Not found in this capture. The " + kind + " inventory is incomplete.");
      return;
    }
    const candidate = entry?.name ?? spelling(arg.text, entries);
    if (indexed && !candidate?.toLowerCase().startsWith(indexedPrefix)) {
      findings.report("project.uncertain", arg, "This indexed tag is missing from the capture. Array elements may be incomplete.");
      return;
    }
    const quote = arg.getText(ctx.file)[0]!;
    const fix = candidate && byName.get(candidate.toLowerCase())
      ? findings.replacement(arg, quote + quoteContent(candidate, quote) + quote) : undefined;
    const message = entry ? "The captured name uses different capitalization."
      : "No matching " + kind + " in this device capture.";
    findings.report("project.reference", arg, message + (fix ? " Did you mean " + candidate + "?" : ""), fix);
  }

  function checkResource(call: ts.CallExpression, path: string | undefined) {
    const arg = call.arguments[0];
    if (!arg) return;
    if (isTag(path)) reference("tag", facts.tags, arg);
    else if (path === "Tags.CreateTagSet" || path === "HMIRuntime.Tags.CreateTagSet") {
      for (const name of ts.isArrayLiteralExpression(arg) ? arg.elements : [arg]) reference("tag", facts.tags, name);
    } else if (path === "HMIRuntime.UI.SysFct.ChangeScreen" || path === "UI.SysFct.ChangeScreen") {
      reference("screen", facts.screens, arg);
    } else if (path === "HMIRuntime.UI.SysFct.OpenScreenInPopup" || path === "UI.SysFct.OpenScreenInPopup") {
      // The first argument names the popup instance, the second is the target screen.
      const screen = call.arguments[1];
      if (screen && !ts.isSpreadElement(arg)) reference("screen", facts.screens, screen);
    } else if (path === "Screen.Items" || path === "Screen.Items.Item") {
      const screen = binding.screen && index(facts.screens).byName.get(binding.screen.toLowerCase());
      if (screen && screen.members) reference("item", screen.members, arg);
    }
  }

  function checkCall(call: ts.CallExpression, outer: boolean) {
    const expr = call.expression;
    const path = hostName(ctx, expr);
    checkResource(call, path);
    if (!ts.isPropertyAccessExpression(expr)) return;
    const name = expr.name.text;
    const key = path ?? unifiedMemberPath(ctx, expr);
    const operation = key && unifiedReference(key);
    if (operation && (operation.simulation === "not-simulated" || operation.simulation === "gap")) {
      findings.report("simulation.gap", expr.name, operation.path + " is outside the offline simulator’s coverage.");
    }
    if (name !== "Read" && name !== "Write") return;
    const tag = resolveTag(expr.expression);
    if (!tag) return;
    if (name === "Write" && call.arguments[0]) checkWrite(findings, tag, call.arguments[0]);
    if (name === "Read" && profile.tagWriteTiming) {
      const receiver = precedingWrite(call, ctx);
      if (receiver && resolveTag(receiver) === tag) {
        findings.report("tags.timing", expr.name, "On the Unified PC V21.1 target this read may still see the previous value. " +
          "The preceding write to " + tag.name + " does not wait for completion.");
      }
    }
    if (!outer || call.questionDotToken || expr.questionDotToken) return;
    if (name === "Write") writes.set(tag, expr.name);
    else {
      if (reads.has(tag)) findings.report("tags.repeated", expr.name, "This handler reads " + tag.name + " again. Check the sampling intent.");
      reads.add(tag);
    }
  }

  return {
    check(node: ts.Node, outer: boolean) {
      if (ts.isCallExpression(node)) checkCall(node, outer);
      if ((ctx.input.kind === "global" || ctx.input.kind === "new") && ts.isPropertyAccessExpression(node) &&
        !binding.screen) {
        const path = hostName(ctx, node);
        const member = path && unifiedReference(path);
        if (member && member.contexts.includes("global with a screen context")) {
          findings.report("api.context", node, "This operation needs a caller with a screen context. " +
            "The global module has no fixed screen.");
        }
      }
      if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.EqualsToken &&
        ts.isPropertyAccessExpression(node.left) && node.left.name.text === "Value") {
        const tag = resolveTag(node.left.expression);
        if (tag) checkWrite(findings, tag, node.right);
      }
    },
    finish() {
      for (const [tag, write] of writes) {
        if (reads.has(tag) && (binding.automatic || binding.triggers?.includes(tag.name))) {
          findings.report("tags.feedback", write, "This handler reads and writes trigger tag " + tag.name +
            ". A write could trigger another update.");
        }
      }
    },
  };
}
