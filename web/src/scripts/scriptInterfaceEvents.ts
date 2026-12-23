import { parse } from "acorn";
import { coerceTagInput } from "../render/bindings/tagInput";
import type { InterfaceEvent } from "./faceplateEvents";
import type { ScriptEvent } from "./scriptCatalog";
import type { RaisedInterfaceEvent } from "./scriptWorkerProtocol";

const signatures = new WeakMap<ScriptEvent, readonly string[] | null>();

function parameters(handler: ScriptEvent): readonly string[] | null {
  const cached = signatures.get(handler);
  if (cached !== undefined) return cached;
  if (!handler.source) return null;
  let names: string[] | null = null;
  try {
    const ast = parse(handler.source, { ecmaVersion: "latest", sourceType: "module" });
    const statement = ast.body[0];
    const fn = statement?.type === "ExportNamedDeclaration" ? statement.declaration : statement;
    if (ast.body.length === 1 && fn?.type === "FunctionDeclaration" &&
        fn.params.every(param => param.type === "Identifier")) {
      names = fn.params.map(param => param.name);
    }
  } catch {
    // An invalid or ambiguous export must not receive interface arguments.
  }
  signatures.set(handler, names);
  return names;
}

/** Match the declared signature without coercing, reordering or dropping incoming values. */
export function interfaceArguments(declaration: InterfaceEvent, event: RaisedInterfaceEvent,
  handler: ScriptEvent | undefined): readonly unknown[] | undefined {
  const { params } = declaration;
  if (Object.keys(event.params).length !== params.length) return;
  if (handler) {
    const names = parameters(handler);
    if (!names || names[0] !== "item" || names.length !== params.length + 1 ||
        params.some(({ name }, i) => name !== names[i + 1])) return;
  }
  const args: unknown[] = [];
  for (const { name, type, isArray } of params) {
    if (!Object.hasOwn(event.params, name)) return;
    const value = event.params[name];
    if (Array.isArray(value) !== isArray) return;
    const targetType = type === "Color" ? "UDInt" : type;
    for (const scalar of Array.isArray(value) ? value : [value]) {
      if (scalar === undefined || coerceTagInput(targetType, scalar) !== scalar) return;
    }
    args.push(value);
  }
  return args;
}
