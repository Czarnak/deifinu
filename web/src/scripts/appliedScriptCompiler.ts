import { strings } from "../strings";
import { resolveAppliedImport } from "./appliedScriptModules";
import { compileScriptModule, type CompiledScriptModule } from "./compileScriptFactory";
import type { ScriptCatalog, ScriptModule } from "./scriptCatalog";

export function compileAppliedModule(catalog: ScriptCatalog, module: ScriptModule): CompiledScriptModule {
  return compileScriptModule(module.source, name => resolveAppliedImport(catalog, module, name)?.id, { instrumentAwait: true });
}

/** Compilation is scoped to one immutable applied catalog. Resolve the whole graph before handing any code to a worker. */
export function createAppliedScriptCompiler(catalog: ScriptCatalog) {
  const cache = new Map<string, CompiledScriptModule>();
  return (moduleId: string): Map<string, CompiledScriptModule> => {
    const programs = new Map<string, CompiledScriptModule>();
    const pending = [moduleId];
    while (pending.length > 0) {
      const id = pending.pop()!;
      if (programs.has(id)) continue;
      const module = catalog.modules.get(id);
      if (!module || module.id !== id) throw new Error(strings.inspector.scripts.sessionProblems.moduleUnavailable);
      const program = cache.get(id) ?? compileAppliedModule(catalog, module);
      cache.set(id, program);
      programs.set(id, program);
      for (const dependency of program.dependencies) pending.push(dependency);
      for (const dependency of program.dynamicDependencies) pending.push(dependency);
    }
    return programs;
  };
}
