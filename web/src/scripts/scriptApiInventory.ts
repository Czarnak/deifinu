import type { AnyNode, Pattern, Program } from "acorn";
import { fullAncestor } from "acorn-walk";
import { resolveAppliedImport } from "./appliedScriptModules";
import { classifyScriptApi, type ScriptApiClass, type ScriptApiContext, type ScriptApiOperation } from "./scriptApi";
import type { ScriptCatalog, ScriptModule } from "./scriptCatalog";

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

interface ImportedCall {
  readonly specifier: string;
  readonly exportName: string;
}

export type ScriptApiReport = Omit<ScriptApiFunction, "moduleId" | "targets"> & {
  exports: readonly string[];
  roleNames?: readonly string[];
  tagNames?: readonly string[];
  awaits?: true;
  callInfo?: {
    readonly index: number;
    readonly localCalls: readonly number[];
    readonly importedCalls: readonly ImportedCall[];
  };
};

type FunctionNode = Extract<AnyNode, { type: "FunctionDeclaration" | "FunctionExpression" | "ArrowFunctionExpression" }>;

interface Binding {
  value?: AnyNode;
  scope?: Scope;
  callable?: FunctionNode;
  imported?: { specifier: string; exportName?: string };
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
  roleNames: Set<string>;
  tagNames: Set<string>;
  calls: Set<Usage>;
  awaits: boolean;
  importedCalls: ImportedCall[];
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

function staticStringArgument(argument: AnyNode | undefined, scope: Scope | undefined): string | undefined {
  const visited = new Set<Binding>();
  while (argument?.type === "Identifier") {
    const binding = lookup(scope, argument.name);
    if (!binding?.value || binding.members || visited.has(binding)) return undefined;
    visited.add(binding);
    argument = binding.value;
    scope = binding.scope;
  }
  if (argument?.type === "Literal" && typeof argument.value === "string") return argument.value;
  if (argument?.type === "TemplateLiteral" && argument.expressions.length === 0) {
    return argument.quasis[0]?.value.cooked ?? undefined;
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

function importedMember(
  root: Binding["imported"], key: AnyNode, computed: boolean,
): Binding["imported"] {
  if (!root || root.exportName !== undefined) return undefined;
  const exportName = !computed && key.type === "Identifier" ? key.name :
    key.type === "Literal" && typeof key.value === "string" ? key.value : undefined;
  return exportName !== undefined ? { specifier: root.specifier, exportName } : undefined;
}

function importedAlias(node: AnyNode, scope: Scope | undefined, seen = new Set<Binding>()): Binding["imported"] {
  if (node.type === "ChainExpression") return importedAlias(node.expression, scope, seen);
  if (node.type === "MemberExpression") {
    return importedMember(importedAlias(node.object, scope, seen), node.property, node.computed);
  }
  if (node.type !== "Identifier") return undefined;
  const binding = lookup(scope, node.name);
  if (binding?.imported) return binding.imported;
  if (!binding?.value || seen.has(binding)) return undefined;
  seen.add(binding);
  let imported = importedAlias(binding.value, binding.scope, seen);
  for (const { literal, computed } of binding.members ?? []) imported = importedMember(imported, literal, computed);
  return imported;
}

function scopesFor(ast: Program, functions: ReadonlyMap<FunctionNode, Usage>, context: ScriptApiContext) {
  const cached = new WeakMap<AnyNode, Scope>();
  const writes: { pattern: Pattern; scope: Scope }[] = [];
  function scopeAt(ancestors: readonly AnyNode[], index: number, hoist = false): Scope | undefined {
    for (let i = index; i >= 0; i--) {
      const owner = ancestors[i];
      if (!owner || !(hoist ? owner.type === "Program" || owner.type === "StaticBlock" || callable(owner) : scopeOwner(owner))) continue;
      // Case bindings start after the switch expression. Body var bindings cannot shadow a parameter default.
      if (owner.type === "SwitchStatement" && owner.discriminant === ancestors[i + 1]) continue;
      if (hoist && callable(owner) && owner.body === ancestors[i + 1]) return scopeAt(ancestors, i + 1);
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
      for (const specifier of node.specifiers) {
        const source = node.source.value;
        const exported = specifier.type === "ImportDefaultSpecifier" ? "default" :
          specifier.type === "ImportSpecifier"
            ? specifier.imported.type === "Identifier" ? specifier.imported.name : specifier.imported.value
            : undefined;
        scope.bindings.set(specifier.local.name, typeof source === "string" ? { imported: {
          specifier: source, ...(typeof exported === "string" && { exportName: exported }),
        } } : {});
      }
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
    functions.set(node, {
      functionName: name, exports: exported ? [name] : [], uses: new Map(), roleNames: new Set(), calls: new Set(),
      tagNames: new Set(), awaits: false, importedCalls: [],
    });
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
  fullAncestor(ast, (node) => {
    if (node.type === "FunctionDeclaration" && node.id && !functions.has(node)) {
      remember(node.id.name, node, false);
    } else if (node.type === "VariableDeclarator" && node.id.type === "Identifier" &&
      callable(node.init) && !functions.has(node.init)) {
      remember(node.id.name, node.init, false);
    }
  });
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
      if (context !== "screen") return undefined;
      for (let current = scope; current; current = current.parent) {
        if (!callable(current.owner) || current.owner.type === "ArrowFunctionExpression") continue;
        return functions.get(current.owner)?.exports.length ? "Screen" : undefined;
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

function terminalParent(node: AnyNode, ancestors: readonly AnyNode[], index = ancestors.length - 1):
  { child: AnyNode; parent?: AnyNode } {
  let child = node;
  for (let i = index - 1; i >= 0; i--) {
    const parent = ancestors[i];
    if (!parent) break;
    if (parent.type !== "ChainExpression") return { child, parent };
    child = parent;
  }
  return { child };
}

function directTagWrite(node: AnyNode, ancestors: readonly AnyNode[]): boolean {
  const { child: handle, parent: member } = terminalParent(node, ancestors);
  if (member?.type !== "MemberExpression" || member.object !== handle) return false;
  const { computed, property } = member;
  const name = !computed && property.type === "Identifier" ? property.name
    : property.type === "Literal" ? property.value : undefined;
  if (name !== "Write" && name !== "Value") return false;
  const { child, parent } = terminalParent(member, ancestors, ancestors.lastIndexOf(member));
  return name === "Write"
    ? parent?.type === "CallExpression" && parent.callee === child
    : parent?.type === "AssignmentExpression" && parent.operator === "=" && parent.left === child;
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

function callersOf<T>(scripts: readonly T[], callees: (script: T) => Iterable<T>,
  matches: (script: T) => boolean): ReadonlySet<T> {
  const callers = new Map<T, T[]>();
  const pending: T[] = [];
  const stopping = new Set<T>();
  for (const script of scripts) {
    if (matches(script)) pending.push(script);
    for (const callee of callees(script)) {
      const calling = callers.get(callee) ?? [];
      callers.set(callee, calling);
      calling.push(script);
    }
  }
  while (pending.length > 0) {
    const current = pending.pop();
    if (current === undefined || stopping.has(current)) continue;
    stopping.add(current);
    for (const caller of callers.get(current) ?? []) pending.push(caller);
  }
  return stopping;
}

export function analyzeScriptApi(
  ast: Program, context: ScriptApiContext,
  onItemLookup?: (name: string | undefined, handler: string | null) => void,
): readonly ScriptApiReport[] {
  const trackAwait = context !== "screen";
  const functions = discoverFunctions(ast);
  const scopeAt = scopesFor(ast, functions, context);
  const initialization: Usage = {
    functionName: null, exports: [], uses: new Map(), roleNames: new Set(), tagNames: new Set(), calls: new Set(),
    awaits: false, importedCalls: [],
  };
  function usageAt(ancestors: readonly AnyNode[]): Usage {
    for (let i = ancestors.length - 2; i >= 0; i--) {
      const ancestor = ancestors[i];
      const owner = callable(ancestor) ? functions.get(ancestor) : undefined;
      if (owner) return owner;
    }
    return initialization;
  }
  fullAncestor(ast, (node, _, ancestors) => {
    if (trackAwait && (node.type === "AwaitExpression" || (node.type === "ForOfStatement" && node.await) ||
        (node.type === "VariableDeclaration" && node.kind === "await using"))) {
      const usage = usageAt(ancestors);
      usage.awaits = true;
      if (context === "faceplate") tally(usage.uses, {
        api: node.type === "AwaitExpression" ? "await" : node.type === "ForOfStatement" ? "for await" : "await using",
        classification: "gap", count: 1,
      });
      return;
    }
    const subject = node.type === "CallExpression" || node.type === "NewExpression" ? node.callee :
      node.type === "TaggedTemplateExpression" ? node.tag : node;
    if (subject === node && node.type !== "MemberExpression") return;
    const scope = scopeAt(ancestors);
    const path = resolvedPath(subject, scope, functions, context);
    // Report references directly to the editor. Raw item names never enter the serialized inventory.
    if (onItemLookup && context === "screen") {
      if (node.type === "CallExpression" && (path === "Screen.Items" || path === "Screen.Items.Item")) {
        onItemLookup(staticStringArgument(node.arguments[0], scope), usageAt(ancestors).functionName);
      } else if (path === "Screen.Items.*" || (node.type === "CallExpression" &&
        (path === "Screen.*" || path === "Screen.*.Item" || path === "Screen.*.*"))) {
        onItemLookup(undefined, usageAt(ancestors).functionName);
      }
    }
    const terminal = path !== undefined && valueRead(path, context);
    const operation = subject !== node ? (terminal ? undefined : "call") :
      memberOperation(node, ancestors) ?? (terminal ? "read" : undefined);
    if (!operation) return;
    const usage = usageAt(ancestors);
    if (operation === "call") {
      if (subject.type === "Identifier") {
        const target = callableAlias(scope, subject.name);
        const callee = target && functions.get(target);
        if (callee) usage.calls.add(callee);
      }
      const imported = importedAlias(subject, scope);
      if (imported?.exportName !== undefined) {
        usage.importedCalls.push({ specifier: imported.specifier, exportName: imported.exportName });
      }
    }
    if (!path) return;
    const rule = classifyScriptApi(path, operation, context);
    if (node.type === "CallExpression") {
      if (rule.path === "HMIRuntime.UserManagement.HasUserRole") {
        const role = staticStringArgument(node.arguments[0], scope);
        if (role) usage.roleNames.add(role);
      }
      if ((rule.path === "Tags" || rule.path === "Tags.Item") && !directTagWrite(node, ancestors)) {
        const tag = staticStringArgument(node.arguments[0], scope);
        if (tag) usage.tagNames.add(tag);
      }
    }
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
  const indices = new Map(scripts.map((script, index) => [script, index]));
  const stopping = callersOf(scripts, ({ calls }) => calls,
    ({ uses }) => [...uses.values()].some((row) => row.classification === "gap" || row.classification === "unknown"));
  const initStops = stopping.has(initialization);
  return scripts.flatMap((report, index): ScriptApiReport[] => {
    if (!report.exports.length && !report.uses.size && !report.calls.size && !report.awaits && !report.importedCalls.length) {
      return [];
    }
    return [{ functionName: report.functionName, exports: report.exports, uses: sorted(report.uses),
      willStop: initStops || stopping.has(report),
      ...(report.roleNames.size && { roleNames: [...report.roleNames] }),
      ...(report.tagNames.size && { tagNames: [...report.tagNames] }),
      ...(report.awaits && { awaits: true }),
      callInfo: {
        index,
        localCalls: [...report.calls].map((callee) => indices.get(callee)!),
        importedCalls: report.importedCalls,
      },
    }];
  });
}

type InventoryModules = Pick<ScriptCatalog, "modules" | "globals" | "globalsByDevice">;
type InventorySources = InventoryModules & Pick<ScriptCatalog, "screens" | "faceplates">;

// Standalone API reports can be built from synthetic, unscoped module sets. Every applied catalog
// supplies the scoped index, including when there are no eligible globals.
function inventoryImport(catalog: InventoryModules, module: ScriptModule, name: string) {
  return catalog.globalsByDevice ? resolveAppliedImport(catalog, module, name) : catalog.globals.get(name);
}

function callLookups(modules: InventorySources["modules"]) {
  return new Map([...modules.values()].map(({ id, api }) => [id, {
    indexed: new Map(api.flatMap((report) => report.callInfo ? [[report.callInfo.index, report] as const] : [])),
    exported: new Map(api.flatMap((report) => report.exports.map((name) => [name, report] as const))),
  }]));
}

function calledScripts(module: ScriptModule, report: ScriptApiReport, lookups: ReturnType<typeof callLookups>,
  catalog: InventoryModules): { module: ScriptModule; report: ScriptApiReport }[] {
  if (!report.callInfo) return [];
  const result: { module: ScriptModule; report: ScriptApiReport }[] = [];
  const local = lookups.get(module.id)?.indexed;
  for (const index of report.callInfo.localCalls) {
    const called = local?.get(index);
    if (called) result.push({ module, report: called });
  }
  for (const { specifier, exportName } of report.callInfo.importedCalls) {
    const imported = inventoryImport(catalog, module, specifier);
    const called = imported && lookups.get(imported.id)?.exported.get(exportName);
    if (imported && called) result.push({ module: imported, report: called });
  }
  return result;
}

export function scriptTagDependencyLookup(catalog: InventoryModules) {
  const { modules } = catalog;
  const lookups = callLookups(modules);
  return (moduleId: string, functionName: string): readonly string[] => {
    const module = modules.get(moduleId);
    const report = lookups.get(moduleId)?.exported.get(functionName);
    if (!module || !report) return [];
    const tags = new Set<string>();
    const visited = new Set<ScriptApiReport>();
    const pending = [{ module, report }];
    for (let cursor = 0; cursor < pending.length; cursor++) {
      const entry = pending[cursor]!;
      if (visited.has(entry.report)) continue;
      visited.add(entry.report);
      for (const tag of entry.report.tagNames ?? []) tags.add(tag);
      for (const called of calledScripts(entry.module, entry.report, lookups, catalog)) pending.push(called);
    }
    return [...tags];
  };
}

function awaitingScripts(catalog: InventorySources): ReadonlySet<ScriptApiReport> {
  const { modules } = catalog;
  const lookups = callLookups(modules);
  type Node = ScriptModule | ScriptApiReport;
  const edges = new Map<Node, Node[]>();
  for (const module of modules.values()) {
    const local = lookups.get(module.id)?.indexed;
    const initialization: Node[] = [];
    const moduleReport = local?.get(0);
    if (moduleReport) initialization.push(moduleReport);
    for (const specifier of module.imports) {
      const imported = inventoryImport(catalog, module, specifier);
      if (imported) initialization.push(imported);
    }
    edges.set(module, initialization);
    for (const report of module.api) {
      const calls = calledScripts(module, report, lookups, catalog);
      edges.set(report, [module, ...calls.map(({ report }) => report)]);
    }
  }
  const awaits = callersOf([...edges.keys()], (node) => edges.get(node) ?? [],
    (node) => "uses" in node && node.awaits === true);
  return new Set([...awaits].filter((node): node is ScriptApiReport => "uses" in node));
}

export function buildScriptApiInventory(catalog: InventorySources): ScriptApiInventory {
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
    for (const { moduleId, functionName, itemId, itemPath, property } of scripts.dynamizations ?? []) {
      add(moduleId, functionName, { sourcePath, itemId, itemPath, property, kind: "faceplate" });
    }
  }
  const totals: UseCounts = new Map();
  const scripts: ScriptApiFunction[] = [];
  const willStopBySource = new Map<string, Set<string>>();
  const awaits = awaitingScripts(catalog);
  for (const module of catalog.modules.values()) {
    const linked = targets.get(module.id);
    for (const report of module.api) {
      for (const use of report.uses) tally(totals, use);
      const bindings = report.exports.flatMap((name) => linked?.get(name) ?? []);
      const willStop = report.willStop || (module.kind === "faceplate" && awaits.has(report));
      if (willStop) {
        for (const { sourcePath, itemId } of bindings) {
          const items = willStopBySource.get(sourcePath) ?? new Set<string>();
          willStopBySource.set(sourcePath, items);
          items.add(itemId);
        }
      }
      scripts.push({ moduleId: module.id, functionName: report.functionName, uses: report.uses, willStop,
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
