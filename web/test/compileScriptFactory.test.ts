import { describe, expect, it } from "vitest";
import { compileScriptFactory, compileScriptModule } from "../src/scripts/compileScriptFactory";

type Exports = Readonly<Record<string, unknown>>;
type ImportModule = (id: string) => Exports;
type AwaitBridge = (operand: unknown) => Promise<{ value: unknown }>;

async function loadFactory(source: string) {
  const module: unknown = await import(/* @vite-ignore */ `data:text/javascript,${encodeURIComponent(source)}`);
  const { default: factory } = module as { default: (...args: unknown[]) => Exports };
  return (resolve?: ImportModule, awaitBridge?: AwaitBridge) =>
    factory(undefined, undefined, undefined, undefined, undefined, resolve, undefined, awaitBridge);
}

function invoke(exports: Exports, name: string, ...args: unknown[]): unknown {
  const handler = exports[name];
  if (typeof handler !== "function") throw new Error(`Fixture export ${name} is unavailable.`);
  return Reflect.apply(handler, undefined, args) as unknown;
}

const resolve = (specifier: string) => specifier === "shared" ? "module-1" : undefined;

describe("compileScriptFactory", () => {
  it("rejects native imports inside an exported handler", () => {
    expect(() => compileScriptFactory('export async function Screen_OnLoaded() { await import("./app.js"); }'))
      .toThrow("Dynamic imports are unavailable");
  });

  it("uses context-local named, namespace and default imports with live state", async () => {
    const shared = await loadFactory(compileScriptFactory(`
      export let counter = 0;
      export function bump() {
        if (this !== undefined) throw new Error("named import acquired a receiver");
        return ++counter;
      }
      export default () => counter * 10;
    `));
    const compiled = compileScriptModule(`
      import compute, { bump, counter } from "shared";
      import * as values from "shared";
      export { counter as latest };
      const \\u005f_deifinuFactory0 = 19;
      function withDefault(initial = counter) { var counter = 9; return initial; }
      export function next() {
        const next = bump();
        const snapshot = { counter };
        const shadow = (counter) => ({ counter });
        return [snapshot.counter, values.counter, next, compute(), withDefault(), shadow(20).counter, __deifinuFactory0];
      }
    `, resolve);
    expect(compiled.dependencies).toEqual(["module-1"]);
    expect(compiled.dynamicDependencies).toEqual([]);
    const consumer = await loadFactory(compiled.source);
    const firstShared = shared();
    const secondShared = shared();
    const first = consumer(() => firstShared);
    const second = consumer(() => secondShared);
    expect(invoke(first, "next")).toEqual([1, 1, 1, 10, 1, 20, 19]);
    expect(invoke(first, "next")).toEqual([2, 2, 2, 20, 2, 20, 19]);
    expect(invoke(second, "next")).toEqual([1, 1, 1, 10, 1, 20, 19]);
    expect(first.latest).toBe(2);
    expect(second.latest).toBe(1);
  });

  it("re-exports names and live star values while leaving default and conflicting names out", async () => {
    const shared = await loadFactory(compileScriptFactory(`
      export let counter = 1;
      export const duplicate = "first";
      export function bump() { return ++counter; }
      export default function () { return 7; }
    `));
    const other = await loadFactory(compileScriptFactory('export const duplicate = "second"; export const other = 2;'));
    const reexport = await loadFactory(compileScriptModule(`
      export * from "shared";
      export * from "other";
      export * as all from "shared";
      export { counter as renamed } from "shared";
    `, (specifier) => specifier).source);
    const sharedExports = shared();
    const otherExports = other();
    const exported = reexport((specifier) => specifier === "shared" ? sharedExports : otherExports);
    expect(Object.keys(exported).sort()).toEqual(["all", "bump", "counter", "other", "renamed"]);
    expect(exported.all).toBe(sharedExports);
    expect(invoke(sharedExports, "default")).toBe(7);
    expect(invoke(exported, "bump")).toBe(2);
    expect(exported.renamed).toBe(2);
    expect(exported.counter).toBe(2);
  });

  it("raises strict assignment errors at invocation while leaving later imported reads live", async () => {
    const compiled = compileScriptModule(`
      import { count } from "shared";
      export function assign() { count = 2; }
      export function destructure() { ({ count } = { count: 3 }); }
      export function update() { (count)++; }
      export function iterate() { for (count of [4]) {} }
      export function read() { return count; }
    `, resolve);
    const factory = await loadFactory(compiled.source);
    const shared = { count: 1 };
    const exported = factory(() => shared);
    for (const name of ["assign", "destructure", "update", "iterate"]) {
      expect(() => invoke(exported, name)).toThrow(TypeError);
    }
    shared.count = 5;
    expect(invoke(exported, "read")).toBe(5);
  });

  it("resolves literal dynamic imports lazily and refuses undeclared or nonliteral imports", async () => {
    const compiled = compileScriptModule(
      'export async function fetchValue() { return (await import("shared")).value; }',
      resolve,
    );
    const resolved: string[] = [];
    const factory = await loadFactory(compiled.source);
    const exports = factory((id) => {
      resolved.push(id);
      return { value: 5 };
    });
    expect(compiled.dependencies).toEqual([]);
    expect(compiled.dynamicDependencies).toEqual(["module-1"]);
    expect(resolved).toEqual([]);
    expect(await invoke(exports, "fetchValue")).toBe(5);
    expect(resolved).toEqual(["module-1"]);
    expect(() => compileScriptModule('import name from "other";', resolve)).toThrow("not in this bundle");
    expect(() => compileScriptModule('export const read = () => import("other");', resolve)).toThrow("not in this bundle");
    expect(() => compileScriptModule('export const read = (specifier) => import(specifier);', resolve))
      .toThrow("requires a literal bundle module name");
  });

  it("keeps top-level module bindings separate from the factory's parameters", async () => {
    const factory = await loadFactory(compileScriptFactory(`
      const Tags = 7;
      export default ({ Tags, argumentType: typeof arguments, receiver: this });
    `));
    expect(factory().default).toEqual({ Tags: 7, argumentType: "undefined", receiver: undefined });
    expect(() => compileScriptFactory("await Promise.resolve()")).toThrow("not in module initialization");
  });

  it("routes explicit awaited values through the bridge in execution order", async () => {
    const compiled = compileScriptModule(`
      import { value } from "shared";
      export async function read() {
        return (await await value) + (await import("shared")).value;
      }
    `, resolve, { instrumentAwait: true });
    const bridged: unknown[] = [];
    const factory = await loadFactory(compiled.source);
    const exports = factory(() => ({ value: 5 }), async (operand) => {
      const value = await operand;
      bridged.push(value);
      return { value };
    });
    expect(await invoke(exports, "read")).toBe(10);
    expect(bridged).toEqual([5, 5, { value: 5 }]);
  });

  it("keeps a rewritten statement apart from a preceding line without a semicolon", async () => {
    const compiled = compileScriptModule(`
      import { record, Entry } from "shared"
      record("module before call")
      record("module call")
      export async function run(flag) {
        record("before await")
        await record("await")
        record("before import")
        import("shared")
        if (flag) record("if")
        else record("else")
        new Entry("new")
        switch (flag) {
          case true:
            record("before case call")
            record("case call")
        }
        class Local {
          static {
            record("before static call")
            record("static call")
          }
        }
        return Local.name
      }
    `, resolve, { instrumentAwait: true });
    const observed: string[] = [];
    const imports = {
      record(value: string) { observed.push(value); },
      Entry: class {
        constructor(value: string) { observed.push(value); }
      },
    };
    const factory = await loadFactory(compiled.source);
    const exports = factory(() => {
      observed.push("resolve shared");
      return imports;
    }, async (operand) => ({ value: await operand }));

    expect(await invoke(exports, "run", true)).toBe("Local");
    expect(await invoke(exports, "run", false)).toBe("Local");
    expect(observed).toEqual([
      "resolve shared", "module before call", "module call",
      "before await", "await", "before import", "resolve shared", "if", "new",
      "before case call", "case call", "before static call", "static call",
      "before await", "await", "before import", "resolve shared", "else", "new",
      "before static call", "static call",
    ]);
  });

  it("preserves await rejection identity and allows the script to catch it", async () => {
    const compiled = compileScriptModule(`
      export async function read(value) { return await value; }
      export async function caught(value) {
        try { return await value; } catch (reason) { return reason; }
      }
    `, undefined, { instrumentAwait: true });
    const factory = await loadFactory(compiled.source);
    const exports = factory(undefined, async (operand) => ({ value: await operand }));
    const reason = { message: "Synthetic refusal" };
    // Native await must preserve arbitrary rejection values, including non-Error objects.
    // eslint-disable-next-line @typescript-eslint/prefer-promise-reject-errors
    const rejected = Promise.reject(reason);
    await expect(invoke(exports, "read", rejected)).rejects.toBe(reason);
    expect(await invoke(exports, "caught", rejected)).toBe(reason);
  });

  it("refuses implicit asynchronous resumptions that the worker cannot monitor", () => {
    expect(() => compileScriptModule(
      'export async function read(values) { for await (const item of values) return item; }',
      undefined, { instrumentAwait: true },
    )).toThrow("for await");
    expect(() => compileScriptModule(
      'export async function read(value) { await using item = value; return item; }',
      undefined, { instrumentAwait: true },
    )).toThrow("await using");
  });

  it.each([
    ["function", "export async function* read() { yield 1; }"],
    ["method", "export const reader = { async *read() { yield 1; } };"],
  ])("refuses an async generator %s in simulated scripts", (_form, source) => {
    expect(() => compileScriptModule(source, undefined, { instrumentAwait: true })).toThrow("Async generators");
  });
});
