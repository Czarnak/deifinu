import { deviceScope } from "../render/bindings/tagValues";
import type { ScriptCatalog, ScriptDiagnostic, ScriptModule } from "./scriptCatalog";

type ModuleIndex = Pick<ScriptCatalog, "globals" | "globalsByDevice">;
type AppliedCatalog = ModuleIndex & Pick<ScriptCatalog, "modules">;

/** Match retained project facts. Root-level Screens and Scripts share ".", unknown paths never match. */
export function scriptDevice(path: string, marker: "screens" | "scripts" | "hmi tags" | "types"): string | undefined {
  const device = deviceScope(path, marker);
  if (device === undefined || /(?:^|\/)(?:scripts|screens|hmi tags|\.{1,2})(?:\/|$)/u.test(device)) return undefined;
  return device || ".";
}

export interface GlobalDeclaration {
  path: string;
  name: string | undefined;
  module: ScriptModule | undefined;
}

/** Reserve names even when a file was too large to load. An unknown alias makes uniqueness unprovable. */
export function indexAppliedGlobals(declarations: readonly GlobalDeclaration[], diagnostics?: ScriptDiagnostic[]): ModuleIndex {
  const scopes = new Map<string, Map<string, GlobalDeclaration | null>>();
  const incomplete = new Set<string>();
  for (const declaration of declarations) {
    const { name, path } = declaration;
    const device = scriptDevice(path, "scripts");
    if (device === undefined) continue;
    if (!name) {
      incomplete.add(device);
      continue;
    }
    const scope = scopes.get(device) ?? new Map<string, GlobalDeclaration | null>();
    scopes.set(device, scope);
    const canonical = name.toLowerCase();
    if (scope.has(canonical)) {
      scope.set(canonical, null);
      diagnostics?.push({ code: "ambiguous-script-module", path,
        message: `More than one global script module on this device is named ${name}.` });
    } else scope.set(canonical, declaration);
  }
  const globalsByDevice = new Map<string, Map<string, ScriptModule>>();
  const globals = new Map<string, ScriptModule>();
  const seen = new Set<string>();
  for (const [device, scope] of scopes) {
    if (incomplete.has(device)) continue;
    const available = new Map<string, ScriptModule>();
    for (const declaration of scope.values()) {
      if (!declaration?.name || !declaration.module) continue;
      const { name, module } = declaration;
      available.set(name, module);
      // Preserve the single-device inventory view. Execution always uses the scoped index.
      if (seen.has(name)) globals.delete(name);
      else globals.set(name, module);
      seen.add(name);
    }
    globalsByDevice.set(device, available);
  }
  return { globals, globalsByDevice };
}

export function appliedGlobals(catalog: ModuleIndex): readonly [string, ScriptModule][] {
  return catalog.globalsByDevice
    ? [...catalog.globalsByDevice.values()].flatMap(scope => [...scope])
    : [...catalog.globals];
}

/** Authorization and the actual compiler must agree on the exact applied object at each path. */
export function resolveAppliedImport(catalog: AppliedCatalog, owner: ScriptModule, name: string): ScriptModule | undefined {
  const device = scriptDevice(owner.path, owner.kind === "global" ? "scripts" : "screens");
  if (device === undefined || owner.id !== owner.path || catalog.modules.get(owner.id) !== owner) return undefined;
  const target = catalog.globalsByDevice?.get(device)?.get(name);
  return target?.kind === "global" && target.id === target.path && scriptDevice(target.path, "scripts") === device &&
    catalog.modules.get(target.id) === target ? target : undefined;
}
