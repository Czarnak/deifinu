import { parse, type AnyNode, type Identifier, type Pattern, type Program } from "acorn";
import { fullAncestor } from "acorn-walk";
import { compileScriptModule } from "./compileScriptFactory";
import type { ScriptModule } from "./scriptCatalog";

const availableGlobals = new Set([
  "Tags", "UI", "HMIRuntime", "Screen", "Faceplate", "Item",
  "undefined", "NaN", "Infinity",
  "Array", "ArrayBuffer", "BigInt", "BigInt64Array", "BigUint64Array", "Boolean", "DataView", "Date",
  "Float32Array", "Float64Array", "Int8Array", "Int16Array", "Int32Array", "Uint8Array",
  "Uint8ClampedArray", "Uint16Array", "Uint32Array", "JSON", "Map", "Math", "Number", "Object",
  "Promise", "Reflect", "RegExp", "Set", "String", "Symbol", "WeakMap", "WeakSet",
  "Error", "AggregateError", "EvalError", "RangeError", "ReferenceError", "SyntaxError", "TypeError", "URIError",
  "decodeURI", "decodeURIComponent", "encodeURI", "encodeURIComponent", "isFinite", "isNaN", "parseFloat", "parseInt",
]);

type FunctionNode = Extract<AnyNode, { type: "FunctionDeclaration" | "FunctionExpression" | "ArrowFunctionExpression" }>;

function isFunction(node: AnyNode): node is FunctionNode {
  return node.type === "FunctionDeclaration" || node.type === "FunctionExpression" || node.type === "ArrowFunctionExpression";
}

function lexicalScope(node: AnyNode): boolean {
  return isFunction(node) || node.type === "Program" || node.type === "BlockStatement" || node.type === "StaticBlock" ||
    node.type === "CatchClause" || node.type === "SwitchStatement" || node.type === "ForStatement" ||
    node.type === "ForInStatement" || node.type === "ForOfStatement" ||
    node.type === "ClassDeclaration" || node.type === "ClassExpression";
}

function patternBindings(pattern: Pattern, visit: (identifier: Identifier) => void): void {
  switch (pattern.type) {
    case "Identifier": visit(pattern); break;
    case "RestElement": patternBindings(pattern.argument, visit); break;
    case "AssignmentPattern": patternBindings(pattern.left, visit); break;
    case "ArrayPattern":
      for (const element of pattern.elements) if (element) patternBindings(element, visit);
      break;
    case "ObjectPattern":
      for (const property of pattern.properties) {
        patternBindings(property.type === "RestElement" ? property.argument : property.value, visit);
      }
      break;
  }
}

export function scopes(program: Program) {
  const namesByScope = new Map<AnyNode, Set<string>>();
  const declarationIdentifiers = new WeakSet<Identifier>();

  function bind(scope: AnyNode | undefined, name: string): void {
    if (!scope) return;
    const names = namesByScope.get(scope) ?? new Set<string>();
    names.add(name);
    namesByScope.set(scope, names);
  }

  function bindPattern(scope: AnyNode | undefined, pattern: Pattern): void {
    patternBindings(pattern, (identifier) => {
      bind(scope, identifier.name);
      declarationIdentifiers.add(identifier);
    });
  }

  fullAncestor(program, (node, _state, path) => {
    const parents = path.slice(0, -1);
    if (node.type === "VariableDeclaration") {
      const owner = node.kind === "var"
        ? parents.findLast((parent) => isFunction(parent) || parent.type === "Program" || parent.type === "StaticBlock")
        : parents.findLast(lexicalScope);
      // Function parameter defaults cannot resolve declarations in the function body.
      const scope = owner && isFunction(owner) && node.kind === "var" ? owner.body : owner;
      for (const { id } of node.declarations) bindPattern(scope, id);
    } else if (isFunction(node)) {
      if (node.type !== "ArrowFunctionExpression") {
        bind(node, "arguments");
        if (node.id) bindPattern(node.type === "FunctionExpression" ? node : parents.findLast(lexicalScope), node.id);
      }
      for (const parameter of node.params) bindPattern(node, parameter);
    } else if (node.type === "CatchClause" && node.param) {
      bindPattern(node, node.param);
    } else if ((node.type === "ClassDeclaration" || node.type === "ClassExpression") && node.id) {
      bindPattern(node, node.id);
      if (node.type === "ClassDeclaration") bindPattern(parents.findLast(lexicalScope), node.id);
    } else if (node.type === "ImportDeclaration") {
      for (const specifier of node.specifiers) bindPattern(program, specifier.local);
    }
  });
  return { namesByScope, declarationIdentifiers };
}

export function scopeApplies(owner: AnyNode, child: AnyNode | undefined): boolean {
  if (owner.type === "SwitchStatement") return owner.discriminant !== child;
  if (owner.type === "ForInStatement" || owner.type === "ForOfStatement") return owner.right !== child;
  return true;
}

interface IsolationImports {
  byHandler: ReadonlyMap<string, ReadonlySet<string>>;
  resolve: (specifier: string) => string | undefined;
}

/** Keep only exact named exports whose free references are safe in the resulting isolated module. */
export function isolatableScriptHandlers(module: ScriptModule, approved: ReadonlySet<string>,
  imports?: IsolationImports): ReadonlySet<string> {
  try {
    const original = parse(module.source, { ecmaVersion: "latest", sourceType: "module" });
    const originalNames = scopes(original).namesByScope.get(original);
    const candidates = new Map<string, Program["body"][number]>();
    for (const statement of original.body) {
      const name = statement.type === "ExportNamedDeclaration" && statement.declaration?.type === "FunctionDeclaration"
        ? statement.declaration.id?.name : undefined;
      if (name && approved.has(name) && module.functions.get(name) === module.source.slice(statement.start, statement.end)) {
        candidates.set(name, statement);
      }
    }

    const dependencies = new Map<string, Set<string>>();
    for (const [name, candidate] of candidates) {
      const allowed = imports?.byHandler.get(name);
      const declarations = original.body.filter((statement) => statement.type === "ImportDeclaration" &&
        allowed?.has(module.source.slice(statement.start, statement.end)));
      const isolated: Program = { ...original, body: [...declarations, candidate] };
      const { namesByScope, declarationIdentifiers } = scopes(isolated);
      const peers = new Set<string>();
      let independent = true;
      fullAncestor(isolated, (node, _state, path) => {
        if (!independent) return;
        if (node.type === "ImportExpression" || (node.type === "MetaProperty" && node.meta.name === "import")) {
          independent = false;
        } else if (node.type === "Identifier" && !declarationIdentifiers.has(node)) {
          const bound = path.slice(0, -1).some((owner, index) =>
            namesByScope.get(owner)?.has(node.name) && scopeApplies(owner, path[index + 1]));
          if (bound) return;
          if (candidates.has(node.name)) peers.add(node.name);
          else if (!availableGlobals.has(node.name) || originalNames?.has(node.name)) independent = false;
        }
      });
      if (!independent) continue;

      try {
        const source = isolated.body.map(({ start, end }) => module.source.slice(start, end)).join("\n");
        const compiled = compileScriptModule(source, imports?.resolve, { instrumentAwait: true });
        if (compiled.dynamicDependencies.length) continue;
        parse(compiled.source, { ecmaVersion: "latest", sourceType: "module" });
        dependencies.set(name, peers);
      } catch {
        // A declaration the worker cannot compile cannot authorize its callers.
      }
    }

    // Removing a declaration can invalidate both its direct and indirect callers.
    for (;;) {
      const unsupported = [...dependencies].filter(([, peers]) => [...peers].some((peer) => !dependencies.has(peer)));
      if (unsupported.length === 0) return new Set(dependencies.keys());
      for (const [name] of unsupported) dependencies.delete(name);
    }
  } catch {
    return new Set();
  }
}

/** Check lexical independence of the exact reviewed declaration before running it alone. */
export function canIsolateScriptHandler(module: ScriptModule, functionName: string): boolean {
  return module.functions.has(functionName) && isolatableScriptHandlers(module, new Set([functionName])).has(functionName);
}
