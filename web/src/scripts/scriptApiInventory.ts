import type { AnyNode, Pattern, Program } from "acorn";
import { fullAncestor } from "acorn-walk";
import { classifyScriptApi, type ScriptApiClass, type ScriptApiContext, type ScriptApiOperation } from "./scriptApi";
import type { ScriptCatalog } from "./scriptCatalog";

export interface ScriptApiUse {
  api: string;
  classification: ScriptApiClass;
  count: number;
}

export interface ScriptApiTarget {
  sourcePath: string;
  itemId: string;
  itemPath: readonly string[];
  kind: "screen" | "faceplate";
  event?: string;
  property?: string;
}

export interface ScriptApiFunction {
  moduleId: string;
  functionName: string | null;
  uses: readonly ScriptApiUse[];
  willStop: boolean;
  targets: readonly ScriptApiTarget[];
}

export interface ScriptApiInventory {
  totals: readonly ScriptApiUse[];
  scripts: readonly ScriptApiFunction[];
  willStopBySource: ReadonlyMap<string, ReadonlySet<string>>;
}

export type ScriptApiReport = Omit<ScriptApiFunction, "moduleId" | "targets"> & { exports: readonly string[] };

type FunctionNode = Extract<AnyNode, { type: "FunctionDeclaration" | "FunctionExpression" | "ArrowFunctionExpression" }>;

interface Binding {
  value?: AnyNode;
  scope?: Scope;
  callable?: FunctionNode;
  runtimePath?: string;
  members?: readonly MemberKey[];
  mutable?: true;
}

interface MemberKey {
  literal: AnyNode;
  computed: boolean;
}

interface Scope {
  owner: AnyNode;
  parent?: Scope;
  bindings: Map<string, Binding>;
}

interface Usage {
  functionName: string | null;
  exports: string[];
  uses: UseCounts;
  calls: Set<Usage>;
}

type UseCounts = Map<string, ScriptApiUse>;

const runtimeRoots: ReadonlyMap<string, string> = new Map([
  ["HMIRuntime", "HMIRuntime"], ["UI", "HMIRuntime.UI"], ["Tags", "Tags"], ["Screen", "Screen"],
  ["Faceplate", "Faceplate"], ["Item", "Item"], ["item", "Item"],
]);

function callable(node: AnyNode | null | undefined): node is FunctionNode {
  return node?.type === "FunctionDeclaration" || node?.type === "FunctionExpression" || node?.type === "ArrowFunctionExpression";
}

function scopeOwner(node: AnyNode): boolean {
  return callable(node) || node.type === "Program" || node.type === "BlockStatement" || node.type === "StaticBlock" ||
    node.type === "ForStatement" || node.type === "ForInStatement" || node.type === "ForOfStatement" ||
    node.type === "SwitchStatement" || node.type === "CatchClause" || node.type === "ClassDeclaration" || node.type === "ClassExpression";
}

function lookup(scope: Scope | undefined, name: string): Binding | undefined {
  for (let current = scope; current; current = current.parent) {
    const binding = current.bindings.get(name);
    if (binding) return binding;
  }
  return undefined;
}

function visitPattern(pattern: Pattern, visit: (name: string, members: readonly MemberKey[] | null) => void,
  members: readonly MemberKey[] | null = []): void {
  switch (pattern.type) {
    case "Identifier": visit(pattern.name, members); break;
    case "RestElement": visitPattern(pattern.argument, visit, null); break;
    case "AssignmentPattern": visitPattern(pattern.left, visit, null); break;
    case "ArrayPattern":
      for (const element of pattern.elements) if (element) visitPattern(element, visit, null);
      break;
    case "ObjectPattern":
      for (const prop of pattern.properties) {
        if (prop.type === "RestElement") visitPattern(prop.argument, visit, null);
        else visitPattern(prop.value, visit, members && [...members, { literal: prop.key, computed: prop.computed }]);
      }
      break;
  }
}

function bindPattern(pattern: Pattern, scope: Scope, binding: Binding = {}): void {
  visitPattern(pattern, (name, members) => {
    const alias: Binding = binding.mutable ? { mutable: true } : {};
    if (members?.length === 0) Object.assign(alias, binding);
    else if (members && binding.value && binding.scope) Object.assign(alias, { value: binding.value, scope: binding.scope, members });
    scope.bindings.set(name, alias);
  });
}

function callableAlias(scope: Scope | undefined, name: string): FunctionNode | undefined {
  const visited = new Set<Binding>();
  let binding = lookup(scope, name);
  while (binding && !visited.has(binding)) {
    if (binding.callable) return binding.callable;
    if (binding.members || binding.value?.type !== "Identifier") break;
    visited.add(binding);
    binding = lookup(binding.scope, binding.value.name);
  }
  return undefined;
}

function scopesFor(ast: Program, functions: ReadonlyMap<FunctionNode, Usage>, context: ScriptApiContext) {
  const cached = new WeakMap<AnyNode, Scope>();
  const writes: { pattern: Pattern; scope: Scope }[] = [];
  function scopeAt(ancestors: readonly AnyNode[], index: number, hoist = false): Scope | undefined {
    for (let i = index; i >= 0; i--) {
      const owner = ancestors[i];
      if (!owner || !(hoist ? owner.type === "Program" || owner.type === "StaticBlock" || callable(owner) : scopeOwner(owner))) continue;
      const known = cached.get(owner);
      if (known) return known;
      const parent = scopeAt(ancestors, i - 1);
      const scope: Scope = { owner, bindings: new Map(), ...(parent ? { parent } : {}) };
      cached.set(owner, scope);
      return scope;
    }
    return undefined;
  }

  fullAncestor(ast, (node, _, ancestors) => {
    const index = ancestors.length - 1;
    const scope = scopeAt(ancestors, index);
    if (!scope) return;
    if (node.type === "VariableDeclaration") {
      const destination = node.kind === "var" ? scopeAt(ancestors, index, true) ?? scope : scope;
      for (const { id, init } of node.declarations) {
        bindPattern(id, destination, {
          ...(node.kind !== "var" && init ? { value: init, scope } : {}),
          ...(callable(init) ? { callable: init } : {}),
          ...(node.kind !== "const" ? { mutable: true } : {}),
        });
      }
    } else if (node.type === "AssignmentExpression") {
      writes.push({ pattern: node.left, scope });
    } else if (node.type === "UpdateExpression" && node.argument.type === "Identifier") {
      writes.push({ pattern: node.argument, scope });
    } else if ((node.type === "ForInStatement" || node.type === "ForOfStatement") && node.left.type !== "VariableDeclaration") {
      writes.push({ pattern: node.left, scope });
    } else if (callable(node)) {
      if (node.type !== "ArrowFunctionExpression" && node.id) {
        scope.bindings.set(node.id.name, { callable: node });
        if (node.type === "FunctionDeclaration") scope.parent?.bindings.set(node.id.name, { callable: node });
      }
      node.params.forEach((parameter, position) => {
        const isHandlerArgument = position === 0 && context !== "global" && Boolean(functions.get(node)?.exports.length) &&
          parameter.type === "Identifier" && (parameter.name === "item" || parameter.name === "triggerDataSet");
        bindPattern(parameter, scope, isHandlerArgument ? {
          runtimePath: parameter.name === "item" ? "Item" : "TriggerDataSet",
        } : {});
      });
    } else if (node.type === "ImportDeclaration") {
      for (const { local } of node.specifiers) scope.bindings.set(local.name, {});
    } else if (node.type === "CatchClause" && node.param) {
      bindPattern(node.param, scope);
    } else if ((node.type === "ClassDeclaration" || node.type === "ClassExpression") && node.id) {
      scope.bindings.set(node.id.name, {});
      if (node.type === "ClassDeclaration") scope.parent?.bindings.set(node.id.name, {});
    }
  });
  for (const { pattern, scope } of writes) {
    visitPattern(pattern, (name) => {
      const binding = lookup(scope, name);
      if (!binding?.mutable) return;
      delete binding.value;
      delete binding.scope;
      delete binding.members;
      delete binding.callable;
    });
  }
  return (ancestors: readonly AnyNode[]) => scopeAt(ancestors, ancestors.length - 1);
}

function discoverFunctions(ast: Program): Map<FunctionNode, Usage> {
  const nodes = new Map<string, FunctionNode>();
  const functions = new Map<FunctionNode, Usage>();
  function remember(name: string, node: FunctionNode, exported: boolean) {
    nodes.set(name, node);
    functions.set(node, { functionName: name, exports: exported ? [name] : [], uses: new Map(), calls: new Set() });
  }
  for (const statement of ast.body) {
    const exported = statement.type === "ExportNamedDeclaration";
    const declaration = exported ? statement.declaration : statement;
    if (declaration?.type === "FunctionDeclaration" && declaration.id) {
      remember(declaration.id.name, declaration, exported);
    } else if (declaration?.type === "VariableDeclaration") {
      for (const { id, init } of declaration.declarations) {
        if (id.type === "Identifier" && callable(init)) remember(id.name, init, exported);
      }
    } else if (statement.type === "ExportDefaultDeclaration" && callable(statement.declaration)) {
      const handler = statement.declaration;
      const name = handler.type === "ArrowFunctionExpression" ? "default" : handler.id?.name ?? "default";
      remember(name, handler, false);
      functions.get(handler)?.exports.push("default");
    }
  }
  for (const statement of ast.body) {
    if (statement.type !== "ExportNamedDeclaration" || statement.source) continue;
    for (const { local, exported } of statement.specifiers) {
      const node = local.type === "Identifier" ? nodes.get(local.name) : undefined;
      const name = exported.type === "Identifier" ? exported.name : exported.value;
      if (node && typeof name === "string") functions.get(node)?.exports.push(name);
    }
  }
  return functions;
}

function valueRead(path: string, context: ScriptApiContext): boolean {
  const rule = classifyScriptApi(path, "read", context);
  return !rule.returns && rule.classification !== "gap" && rule.classification !== "unknown";
}

function findMember(root: string, key: MemberKey, context: ScriptApiContext): string | undefined {
  if (valueRead(root, context)) return undefined;
  if (root === "Faceplate.Properties") return `${root}.*`;
  if (!key.computed && key.literal.type === "Identifier") return `${root}.${key.literal.name}`;
  if (key.literal.type === "Literal" && typeof key.literal.value === "string" &&
    /^[$A-Z_a-z][$\w]*$/.test(key.literal.value)) {
    const member = classifyScriptApi(`${root}.${key.literal.value}`, "read");
    if (member.classification !== "unknown") return member.path;
  }
  return `${root}.*`;
}

function resolvedPath(node: AnyNode, scope: Scope | undefined, functions: ReadonlyMap<FunctionNode, Usage>,
  context: ScriptApiContext, seen = new Set<Binding>()): string | undefined {
  switch (node.type) {
    case "ChainExpression": return resolvedPath(node.expression, scope, functions, context, seen);
    case "Identifier": {
      const binding = lookup(scope, node.name);
      if (!binding) return runtimeRoots.get(node.name);
      if (binding.runtimePath) return binding.runtimePath;
      if (!binding.value || seen.has(binding)) return undefined;
      seen.add(binding);
      let path = resolvedPath(binding.value, binding.scope, functions, context, seen);
      seen.delete(binding);
      for (const key of binding.members ?? []) {
        if (!path) break;
        path = findMember(path, key, context);
      }
      return path;
    }
    case "ThisExpression": {
      for (let current = scope; current; current = current.parent) {
        if (!callable(current.owner) || current.owner.type === "ArrowFunctionExpression") continue;
        if (!functions.get(current.owner)?.exports.length) return undefined;
        if (context === "screen") return "Screen";
        if (context === "faceplate") return "Faceplate";
      }
      return undefined;
    }
    case "MemberExpression": {
      const root = resolvedPath(node.object, scope, functions, context, seen);
      return root ? findMember(root, { literal: node.property, computed: node.computed }, context) : undefined;
    }
    case "CallExpression": {
      const path = resolvedPath(node.callee, scope, functions, context, seen);
      return path ? classifyScriptApi(path, "call", context).returns : undefined;
    }
    default: return undefined;
  }
}

function terminalParent(node: AnyNode, ancestors: readonly AnyNode[]): { child: AnyNode; parent?: AnyNode } {
  let child = node;
  for (let i = ancestors.length - 2; i >= 0; i--) {
    const parent = ancestors[i];
    if (!parent) break;
    if (parent.type !== "ChainExpression") return { child, parent };
    child = parent;
  }
  return { child };
}

function memberOperation(node: AnyNode, ancestors: readonly AnyNode[]): ScriptApiOperation | undefined {
  const { child, parent } = terminalParent(node, ancestors);
  if ((parent?.type === "MemberExpression" && parent.object === child) ||
    ((parent?.type === "CallExpression" || parent?.type === "NewExpression") && parent.callee === child) ||
    (parent?.type === "TaggedTemplateExpression" && parent.tag === child)) return undefined;
  if ((parent?.type === "AssignmentExpression" && parent.left === child) ||
    (parent?.type === "UpdateExpression" && parent.argument === child) ||
    (parent?.type === "UnaryExpression" && parent.operator === "delete")) return "write";
  return "read";
}

function publicApiPath(path: string): string {
  const member = classifyScriptApi(path, "read");
  if (member.classification !== "unknown") return member.path;
  // Unknown identifiers, even unquoted dot members, can contain project-specific names.
  for (let end = path.lastIndexOf("."); end > 0; end = path.lastIndexOf(".", end - 1)) {
    const prefix = classifyScriptApi(path.slice(0, end), "read");
    if (prefix.classification !== "unknown") return prefix.path.endsWith(".*") ? prefix.path : `${prefix.path}.*`;
  }
  return "*";
}

function tally(counts: UseCounts, row: ScriptApiUse): void {
  const key = `${row.api}\0${row.classification}`;
  const existing = counts.get(key);
  if (existing) existing.count += row.count;
  else counts.set(key, { ...row });
}

function sorted(counts: UseCounts): ScriptApiUse[] {
  return [...counts.values()].sort((a, b) => a.api.localeCompare(b.api) || a.classification.localeCompare(b.classification));
}

function stoppingScripts(scripts: readonly Usage[]): ReadonlySet<Usage> {
  const callers = new Map<Usage, Usage[]>();
  const pending: Usage[] = [];
  const stopping = new Set<Usage>();
  for (const script of scripts) {
    if ([...script.uses.values()].some((row) => row.classification === "gap" || row.classification === "unknown"))
      pending.push(script);
    for (const callee of script.calls) {
      const calling = callers.get(callee) ?? [];
      callers.set(callee, calling);
      calling.push(script);
    }
  }
  while (pending.length > 0) {
    const current = pending.pop();
    if (!current || stopping.has(current)) continue;
    stopping.add(current);
    for (const caller of callers.get(current) ?? []) pending.push(caller);
  }
  return stopping;
}

export function analyzeScriptApi(ast: Program, context: ScriptApiContext): readonly ScriptApiReport[] {
  const functions = discoverFunctions(ast);
  const scopeAt = scopesFor(ast, functions, context);
  const initialization: Usage = { functionName: null, exports: [], uses: new Map(), calls: new Set() };
  fullAncestor(ast, (node, _, ancestors) => {
    const subject = node.type === "CallExpression" || node.type === "NewExpression" ? node.callee :
      node.type === "TaggedTemplateExpression" ? node.tag : node;
    if (subject === node && node.type !== "MemberExpression") return;
    const scope = scopeAt(ancestors);
    const path = resolvedPath(subject, scope, functions, context);
    const terminal = path !== undefined && valueRead(path, context);
    const operation = subject !== node ? (terminal ? undefined : "call") :
      memberOperation(node, ancestors) ?? (terminal ? "read" : undefined);
    if (!operation) return;
    let usage = initialization;
    for (let i = ancestors.length - 2; i >= 0; i--) {
      const ancestor = ancestors[i];
      const owner = callable(ancestor) ? functions.get(ancestor) : undefined;
      if (owner) { usage = owner; break; }
    }
    if (operation === "call" && subject.type === "Identifier") {
      const target = callableAlias(scope, subject.name);
      const callee = target && functions.get(target);
      if (callee) usage.calls.add(callee);
    }
    if (!path) return;
    const rule = classifyScriptApi(path, operation, context);
    if (operation === "read" && rule.classification === "gap") {
      const call = classifyScriptApi(path, "call", context);
      // Fetching a supported method as a value does not invoke it or stop a script.
      if (call.classification !== "gap" && call.classification !== "unknown") return;
    }
    if (!rule.namespace || operation !== "read") tally(usage.uses, {
      api: publicApiPath(rule.path), classification: rule.classification, count: 1,
    });
  });
  const scripts = [initialization, ...functions.values()];
  const stopping = stoppingScripts(scripts);
  const initStops = stopping.has(initialization);
  return scripts.filter((report) => report.exports.length || report.uses.size || report.calls.size)
    .map((report) => ({ functionName: report.functionName, exports: report.exports, uses: sorted(report.uses),
      willStop: initStops || stopping.has(report) }));
}

export function buildScriptApiInventory(catalog: Pick<ScriptCatalog, "screens" | "faceplates" | "modules">): ScriptApiInventory {
  const targets = new Map<string, Map<string, ScriptApiTarget[]>>();
  function add(moduleId: string | undefined, functionName: string, target: ScriptApiTarget) {
    if (!moduleId || !functionName) return;
    const module = targets.get(moduleId) ?? new Map<string, ScriptApiTarget[]>();
    targets.set(moduleId, module);
    const bindings = module.get(functionName) ?? [];
    module.set(functionName, bindings);
    bindings.push(target);
  }
  for (const [sourcePath, scripts] of catalog.screens) {
    for (const { moduleId, functionName, itemId, itemPath, event } of scripts.events) {
      add(moduleId, functionName, { sourcePath, itemId, itemPath, event, kind: "screen" });
    }
    for (const { moduleId, functionName, itemId, itemPath, property } of scripts.dynamizations) {
      add(moduleId, functionName, { sourcePath, itemId, itemPath, property, kind: "screen" });
    }
  }
  for (const [sourcePath, scripts] of catalog.faceplates) {
    for (const { moduleId, functionName, itemId, itemPath, event } of scripts.events) {
      add(moduleId, functionName, { sourcePath, itemId, itemPath, event, kind: "faceplate" });
    }
  }
  const totals: UseCounts = new Map();
  const scripts: ScriptApiFunction[] = [];
  const willStopBySource = new Map<string, Set<string>>();
  for (const module of catalog.modules.values()) {
    const linked = targets.get(module.id);
    for (const report of module.api) {
      for (const use of report.uses) tally(totals, use);
      const bindings = report.exports.flatMap((name) => linked?.get(name) ?? []);
      if (report.willStop) {
        for (const { sourcePath, itemId } of bindings) {
          const items = willStopBySource.get(sourcePath) ?? new Set<string>();
          willStopBySource.set(sourcePath, items);
          items.add(itemId);
        }
      }
      scripts.push({ moduleId: module.id, functionName: report.functionName, uses: report.uses, willStop: report.willStop,
        targets: bindings });
    }
  }
  return { totals: sorted(totals), scripts, willStopBySource };
}

export function serializeScriptApiInventory(inventory: ScriptApiInventory): string {
  return JSON.stringify({ scripts: inventory.scripts.map(({ uses }) => {
    const counts = new Map<string, number>();
    for (const { api, count } of uses) counts.set(api, (counts.get(api) ?? 0) + count);
    return [...counts].map(([api, count]) => ({ api, count }));
  }) }, null, 2);
}
