import { parse, type Identifier, type Node, type Program } from "acorn";
import { fullAncestor } from "acorn-walk";
import { scopes } from "../scripts/scriptIsolation";

/** Multiple YAML bindings may share one declaration. Compare that declaration only once. */
export class BoundHandler {
  shape = "";
  constructor(public binding: string) {}
}

interface SymbolKey {
  type: "BoundHandler";
  binding: string;
  name?: string;
}

function shape(value: unknown, symbols: WeakMap<Node, SymbolKey>): string {
  return JSON.stringify(value, function (key, part: unknown) {
    // Keep template raw spellings, which a tagged template can observe.
    const { type } = this as { type?: string };
    if (type !== undefined && (key === "start" || key === "end" || (type === "Literal" && key === "raw"))) return undefined;
    if (typeof part === "bigint") return { bigint: String(part) };
    // JSON would otherwise collapse a finite-looking literal such as 1e500 to null.
    if (typeof part === "number" && !Number.isFinite(part)) return { number: String(part) };
    return symbols.get(part as Node) ?? part;
  });
}

export class ScriptBindings {
  private readonly program: Program;
  private readonly declarations = new Map<string, { statement: Node; id: Identifier }>();
  private readonly handlers = new Map<string, BoundHandler>();
  private readonly paths = new Set<string>();

  constructor(private readonly module: string, source: string) {
    this.program = parse(source, { ecmaVersion: "latest", sourceType: "module" });
    for (const statement of this.program.body) {
      if (statement.type !== "ExportNamedDeclaration" || statement.declaration?.type !== "FunctionDeclaration") continue;
      const { id } = statement.declaration;
      if (id) this.declarations.set(id.name, { statement, id });
    }
  }

  get empty(): boolean { return !this.program.body.length; }

  bind(name: string, path: string): BoundHandler | undefined {
    if (!this.declarations.has(name) || this.paths.has(path)) return undefined;
    this.paths.add(path);
    // The first binding in sorted order identifies an export independently of YAML and JS order.
    // Splitting or coalescing a shared function therefore changes at least one binding.
    const binding = `${this.module}:${path}`;
    const handler = this.handlers.get(name) ?? new BoundHandler(binding);
    if (binding < handler.binding) handler.binding = binding;
    this.handlers.set(name, handler);
    return handler;
  }

  /** Finalize all handler shapes and return the ordered statements outside the bound exports. */
  compareContext(): string | undefined {
    const symbols = new WeakMap<Node, SymbolKey>();
    const keys = new Map<string, SymbolKey>();
    const linked = new Set<Node>();
    for (const [name, handler] of this.handlers) {
      const { id, statement } = this.declarations.get(name)!;
      const key: SymbolKey = { type: "BoundHandler", binding: handler.binding };
      keys.set(name, key);
      symbols.set(id, key);
      linked.add(statement);
    }
    if (keys.size) {
      const { namesByScope, declarationIdentifiers } = scopes(this.program);
      let dynamic = false;
      fullAncestor(this.program, (node, _state, ancestors) => {
        if (node.type === "ImportExpression" || (node.type === "MemberExpression" && node.computed)) dynamic = true;
        if (node.type !== "Identifier" || declarationIdentifiers.has(node)) return;
        if (node.name === "eval" || node.name === "Function") dynamic = true;
        const key = keys.get(node.name);
        if (!key) return;
        for (let i = 1; i < ancestors.length - 1; i++) {
          const owner = ancestors[i]!;
          if (owner.type === "SwitchStatement" && owner.discriminant === ancestors[i + 1]) continue;
          if (namesByScope.get(owner)?.has(node.name)) return;
        }
        // A direct call cannot inspect the callee's name. Other uses may expose the function
        // (including shorthand keys and aliases), so retain the spelling everywhere for it.
        const parent = ancestors.at(-2);
        if (parent?.type !== "CallExpression" || parent.callee !== node) key.name = node.name;
        symbols.set(node, key);
      });
      if (dynamic) for (const [name, key] of keys) key.name = name;
    }
    for (const [name, handler] of this.handlers) {
      handler.shape = shape(this.declarations.get(name)!.statement, symbols);
    }
    const rest = this.program.body.filter((statement) => !linked.has(statement));
    return rest.length ? shape(rest, symbols) : undefined;
  }
}
