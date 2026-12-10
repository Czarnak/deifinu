import { describe, expect, it } from "vitest";
import { compileScriptFactory, compileScriptModule } from "../src/scripts/compileScriptFactory";

type Exports = Readonly<Record<string, unknown>>;
type ImportModule = (id: string) => Exports;

async function loadFactory(source: string) {
  const module: unknown = await import(/* @vite-ignore */ `data:text/javascript,${encodeURIComponent(source)}`);
  const { default: factory } = module as { default: (...args: unknown[]) => Exports };
  return (resolve?: ImportModule) => factory(undefined, undefined, undefined, undefined, undefined, resolve);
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
});
