import { parse } from "acorn";
import { simple } from "acorn-walk";

/** Compile a module with named function exports into an independently initialized context. */
export function compileScriptFactory(source: string): string {
  const module = parse(source, { ecmaVersion: "latest", sourceType: "module" });
  simple(module, {
    ImportExpression() { throw new SyntaxError("Dynamic imports are unavailable in script factories."); },
  });
  const parts: string[] = [];
  const exports: string[] = [];
  let position = 0;
  for (const statement of module.body) {
    if (statement.type === "ExportNamedDeclaration" && statement.declaration?.type === "FunctionDeclaration") {
      const { id, start } = statement.declaration;
      if (!id) throw new SyntaxError("A script export needs a function name.");
      parts.push(source.slice(position, statement.start));
      position = start;
      exports.push(id.name);
    } else if (statement.type === "ImportDeclaration" || statement.type.startsWith("Export")) {
      throw new SyntaxError("Expected a named function export in the script module.");
    }
  }
  parts.push(source.slice(position));
  return `export default function (Tags, UI, HMIRuntime, Screen, Faceplate, imports) {\n"use strict";\n${parts.join("")}\nreturn { ${exports.join(", ")} };\n}`;
}
