import { parse, type AnyNode, type Identifier, type Literal, type Pattern, type Program } from "acorn";
import { fullAncestor } from "acorn-walk";

type ResolveImport = (specifier: string) => string | undefined;

const unsafeCodeCharMap: Readonly<Record<string, string>> = {
  "<": "\\u003C",
  ">": "\\u003E",
  "/": "\\u002F",
  "\u2028": "\\u2028",
  "\u2029": "\\u2029",
};

const unsafeCodeChars = /[<>/\u2028\u2029]/g;

function escapeUnsafeChars(text: string): string {
  return text.replace(unsafeCodeChars, (char) => unsafeCodeCharMap[char] ?? char);
}

interface ScriptCompileOptions {
  instrumentAwait?: boolean;
}

export interface CompiledScriptModule {
  source: string;
  dependencies: readonly string[];
  dynamicDependencies: readonly string[];
}

interface Edit {
  start: number;
  end: number;
  text: string;
}

type FunctionNode = Extract<AnyNode, { type: "FunctionDeclaration" | "FunctionExpression" | "ArrowFunctionExpression" }>;

function isFunction(node: AnyNode): node is FunctionNode {
  return node.type === "FunctionDeclaration" || node.type === "FunctionExpression" || node.type === "ArrowFunctionExpression";
}

function bindingNames(pattern: Pattern): string[] {
  switch (pattern.type) {
    case "Identifier": return [pattern.name];
    case "RestElement": return bindingNames(pattern.argument);
    case "AssignmentPattern": return bindingNames(pattern.left);
    case "ArrayPattern": return pattern.elements.flatMap((element) => element ? bindingNames(element) : []);
    case "ObjectPattern": return pattern.properties.flatMap((part) =>
      bindingNames(part.type === "RestElement" ? part.argument : part.value));
    default: return [];
  }
}

function lexicalScope(node: AnyNode): boolean {
  return isFunction(node) || node.type === "Program" || node.type === "BlockStatement" || node.type === "StaticBlock" ||
    node.type === "CatchClause" || node.type === "SwitchStatement" || node.type === "ForStatement" ||
    node.type === "ForInStatement" || node.type === "ForOfStatement" ||
    node.type === "ClassDeclaration" || node.type === "ClassExpression";
}

function importShadows(module: Program, imported: ReadonlyMap<string, string>): ReadonlyMap<AnyNode, ReadonlySet<string>> {
  const scopes = new Map<AnyNode, Set<string>>();

  function bind(scope: AnyNode | undefined, names: readonly string[]) {
    if (!scope) return;
    for (const name of names) {
      if (!imported.has(name)) continue;
      const bindings = scopes.get(scope) ?? new Set<string>();
      bindings.add(name);
      scopes.set(scope, bindings);
    }
  }

  fullAncestor(module, (node, _state, path) => {
    const parents = path.slice(0, -1);
    if (node.type === "VariableDeclaration") {
      const owner = node.kind === "var"
        ? parents.findLast((parent) => isFunction(parent) || parent.type === "StaticBlock" || parent.type === "Program")
        : parents.findLast(lexicalScope);
      // Function parameter defaults cannot see var declarations from the function body.
      const scope = node.kind === "var" && owner && isFunction(owner) ? owner.body : owner;
      for (const declaration of node.declarations) bind(scope, bindingNames(declaration.id));
    } else if (isFunction(node)) {
      for (const parameter of node.params) bind(node, bindingNames(parameter));
      if (node.type === "FunctionDeclaration" && node.id) bind(parents.findLast(lexicalScope), [node.id.name]);
      if (node.type === "FunctionExpression" && node.id) bind(node, [node.id.name]);
    } else if (node.type === "CatchClause" && node.param) {
      bind(node, bindingNames(node.param));
    } else if (node.type === "ClassDeclaration" || node.type === "ClassExpression") {
      if (!node.id) return;
      bind(node, [node.id.name]);
      if (node.type === "ClassDeclaration") bind(parents.findLast(lexicalScope), [node.id.name]);
    }
  });
  return scopes;
}

function replaceImportedReads(module: Program, imported: ReadonlyMap<string, string>, edits: Edit[]) {
  if (!imported.size) return;
  const shadows = importShadows(module, imported);
  fullAncestor(module, (node, _state, path, walkType) => {
    if (node.type !== "Identifier" || walkType === "VariablePattern") return;
    const access = imported.get(node.name);
    if (!access) return;
    const parents = path.slice(0, -1);
    if (parents.some((owner, index) => shadows.get(owner)?.has(node.name) &&
      !(owner.type === "SwitchStatement" && owner.discriminant === (parents[index + 1] ?? node)))) return;
    const parent = parents.at(-1);
    // Keep an attempted assignment on the const binding, where strict mode raises the error.
    let target: AnyNode = node;
    let ownerIndex = parents.length - 1;
    let owner = parents[ownerIndex];
    while (owner?.type === "ParenthesizedExpression" && owner.expression === target) {
      target = owner;
      owner = parents[--ownerIndex];
    }
    if ((owner?.type === "UpdateExpression" && owner.argument === target) ||
      ((owner?.type === "AssignmentExpression" || owner?.type === "ForInStatement" ||
        owner?.type === "ForOfStatement") && owner.left === target)) return;
    // Directly calling a named import must not pass its namespace as the function receiver.
    const value = `(0, ${access})`;
    const shorthand = parent?.type === "Property" && parent.shorthand && parent.value === node;
    edits.push({ start: node.start, end: node.end, text: shorthand ? `${node.name}: ${value}` : value });
  });
}

function applyEdits(source: string, edits: Edit[], expressionStatementStarts: ReadonlySet<number>): string {
  const parts: string[] = [];
  let position = 0;
  for (const { start, end, text } of edits.sort((a, b) => a.start - b.start)) {
    if (start < position) throw new SyntaxError("Overlapping script transformations.");
    // A rewrite beginning with `(` must not continue the preceding statement.
    parts.push(source.slice(position, start), expressionStatementStarts.has(start) ? `;${text}` : text);
    position = end;
  }
  parts.push(source.slice(position));
  return parts.join("");
}

function exportName(node: Identifier | Literal): string {
  if (node.type === "Identifier") return node.name;
  if (typeof node.value === "string") return node.value;
  throw new SyntaxError("Script module names must be strings.");
}

/** Lower bundle imports to context-local lookups and optionally route await resumption through the worker. */
export function compileScriptModule(
  source: string, resolveImport?: ResolveImport, { instrumentAwait = false }: ScriptCompileOptions = {},
): CompiledScriptModule {
  const names = new Set<string>();
  const module = parse(source, {
    ecmaVersion: "latest",
    sourceType: "module",
    preserveParens: true,
    onToken(token) {
      // Acorn supplies a decoded token value at runtime, including for escaped identifiers.
      if ("value" in token && typeof token.value === "string") names.add(token.value);
    },
  });
  let serial = 0;
  function freshName() {
    let name: string;
    do { name = `__deifinuFactory${serial++}`; } while (names.has(name));
    return name;
  }
  const imports = freshName();
  const namespace = freshName();
  const helpers = freshName();
  const awaitBridge = instrumentAwait ? freshName() : undefined;
  const dependencies = new Map<string, string>();
  const dynamicDependencies = new Set<string>();
  const namedImports = new Map<string, string>();
  const exports = new Map<string, string>();
  const copiedExports: [name: string, local: string][] = [];
  const stars = new Set<string>();
  const prelude: string[] = [];
  const edits: Edit[] = [];

  function dependency(specifier: string, dynamic: boolean): string {
    if (dynamic && !resolveImport) throw new SyntaxError("Dynamic imports are unavailable without a bundle catalog.");
    const id = resolveImport?.(specifier);
    if (id === undefined) throw new SyntaxError(`Script import ${JSON.stringify(specifier)} is not in this bundle.`);
    if (dynamic) {
      dynamicDependencies.add(id);
      return id;
    }
    let local = dependencies.get(id);
    if (!local) {
      local = freshName();
      dependencies.set(id, local);
      prelude.push(`const ${local} = ${imports}(${JSON.stringify(id)});`);
    }
    return local;
  }

  function exportedBinding(local: string, name: string): string {
    prelude.push(`${helpers}.requireExport(${local}, ${JSON.stringify(name)}, ${
      JSON.stringify(`Missing script export ${JSON.stringify(name)}.`)
    });`);
    return `${local}[${JSON.stringify(name)}]`;
  }

  for (const statement of module.body) {
    switch (statement.type) {
      case "ImportDeclaration": {
        if (statement.attributes?.length) throw new SyntaxError("Script import attributes are unavailable.");
        const local = dependency(exportName(statement.source), false);
        for (const specifier of statement.specifiers) {
          const name = specifier.local.name;
          if (specifier.type === "ImportNamespaceSpecifier") {
            prelude.push(`const ${name} = ${local};`);
          } else {
            const imported = specifier.type === "ImportDefaultSpecifier" ? "default" : exportName(specifier.imported);
            const access = exportedBinding(local, imported);
            namedImports.set(name, access);
            // Reads use the live namespace. The const binding serves only as an immutable assignment target.
            prelude.push(`const ${name} = void 0;`);
          }
        }
        edits.push({ start: statement.start, end: statement.end, text: ";" });
        break;
      }
      case "ExportNamedDeclaration": {
        if (statement.attributes?.length) throw new SyntaxError("Script export attributes are unavailable.");
        const { declaration, source: origin } = statement;
        if (declaration) {
          const names = declaration.type === "VariableDeclaration"
            ? declaration.declarations.flatMap(({ id }) => bindingNames(id))
            : declaration.id ? [declaration.id.name] : [];
          for (const name of names) exports.set(name, name);
          edits.push({ start: statement.start, end: declaration.start, text: "" });
        } else {
          const local = origin && dependency(exportName(origin), false);
          for (const specifier of statement.specifiers) {
            const name = exportName(specifier.exported);
            const binding = exportName(specifier.local);
            if (local) exports.set(name, exportedBinding(local, binding));
            else copiedExports.push([name, binding]);
          }
          edits.push({ start: statement.start, end: statement.end, text: ";" });
        }
        break;
      }
      case "ExportDefaultDeclaration": {
        const declaration = statement.declaration;
        const declaredName = declaration.type === "FunctionDeclaration" || declaration.type === "ClassDeclaration"
          ? declaration.id?.name : undefined;
        const local = declaredName ?? freshName();
        exports.set("default", local);
        edits.push({ start: statement.start, end: declaration.start, text: declaredName ? "" : `const ${local} = ` });
        if (!declaredName) edits.push({ start: statement.end, end: statement.end, text: ";" });
        break;
      }
      case "ExportAllDeclaration": {
        if (statement.attributes?.length) throw new SyntaxError("Script export attributes are unavailable.");
        const local = dependency(exportName(statement.source), false);
        if (statement.exported) exports.set(exportName(statement.exported), local);
        else stars.add(local);
        edits.push({ start: statement.start, end: statement.end, text: ";" });
        break;
      }
    }
  }
  for (const [name, local] of copiedExports) exports.set(name, namedImports.get(local) ?? local);

  const expressionStatementStarts = new Set<number>();
  fullAncestor(module, (node, _state, path) => {
    if (awaitBridge && isFunction(node) && node.async && node.generator) {
      throw new SyntaxError("Async generators are unavailable in simulated script functions.");
    } else if (node.type === "ExpressionStatement") {
      const owner = path.at(-2)?.type;
      // An empty statement would detach an unbraced if, loop, or label body.
      if (owner === "Program" || owner === "BlockStatement" || owner === "StaticBlock" || owner === "SwitchCase") {
        expressionStatementStarts.add(node.start);
      }
    } else if (node.type === "ImportExpression") {
      if (node.source.type !== "Literal" || typeof node.source.value !== "string" || node.options) {
        throw new SyntaxError("Script import() requires a literal bundle module name without options.");
      }
      const id = dependency(node.source.value, true);
      edits.push({ start: node.start, end: node.end, text: `(async () => ${imports}(${escapeUnsafeChars(JSON.stringify(id))}))()` });
    } else if (node.type === "AwaitExpression") {
      if (!path.some(isFunction)) throw new SyntaxError("Use await inside a script function, not in module initialization.");
      if (awaitBridge) {
        // Keep the operand text intact so nested awaits and import rewrites can compose.
        // The bridge fulfills a value envelope to prevent a second thenable assimilation.
        edits.push(
          { start: node.start, end: node.start + "await".length, text: `(await ${awaitBridge}(` },
          { start: node.end, end: node.end, text: ")).value" },
        );
      }
    } else if ((node.type === "ForOfStatement" && node.await) ||
      (node.type === "VariableDeclaration" && node.kind === "await using")) {
      if (!path.some(isFunction)) throw new SyntaxError("Use await inside a script function, not in module initialization.");
      if (awaitBridge) throw new SyntaxError("for await and await using are unavailable in simulated script functions.");
    } else if (node.type === "MetaProperty" && node.meta.name === "import") {
      throw new SyntaxError("import.meta is unavailable in bundle scripts.");
    }
  });
  replaceImportedReads(module, namedImports, edits);
  const getters = [...exports].map(([name, expression]) => `get [${JSON.stringify(name)}]() { return ${expression}; }`);
  const exportObject = ["__proto__: null", ...getters].join(", ");
  // Capture the helpers before any factory body runs. A script can shadow ordinary global names.
  const staticHelpers = `
const ${helpers} = (() => {
  const { hasOwn, keys, create, defineProperty, freeze } = Object;
  const MissingExport = SyntaxError;
  return {
    requireExport(namespace, key, message) {
      if (!hasOwn(namespace, key)) throw new MissingExport(message);
    },
    complete(explicit, stars) {
      const candidates = create(null);
      for (let index = 0; index < stars.length; index++) {
        const star = stars[index];
        const names = keys(star);
        for (let nameIndex = 0; nameIndex < names.length; nameIndex++) {
          const key = names[nameIndex];
          if (key !== "default" && !hasOwn(explicit, key)) {
            candidates[key] = hasOwn(candidates, key) ? null : star;
          }
        }
      }
      const names = keys(candidates);
      for (let index = 0; index < names.length; index++) {
        const key = names[index];
        const star = candidates[key];
        if (star) defineProperty(explicit, key, { __proto__: null, enumerable: true, get: () => star[key] });
      }
      return freeze(explicit);
    },
  };
})();`;
  return {
    source: `${staticHelpers}\nexport default (Tags, UI, HMIRuntime, Screen, Faceplate, ${imports}, Item${
      awaitBridge ? `, ${awaitBridge}` : ""
    }) => {\n` +
      `"use strict";\nreturn (() => {\n${prelude.join("\n")}\n${applyEdits(source, edits, expressionStatementStarts)}\n` +
      `const ${namespace} = { ${exportObject} };\nreturn ${helpers}.complete(${namespace}, [${[...stars].join(", ")}]);\n})();\n}`,
    dependencies: [...dependencies.keys()],
    dynamicDependencies: [...dynamicDependencies],
  };
}

/** Compile a standalone script module for the worker probe or a Node test. */
export function compileScriptFactory(source: string): string {
  return compileScriptModule(source).source;
}
