import { parse, type FunctionDeclaration, type Program } from "acorn";
import { fullAncestor } from "acorn-walk";
import { compileAppliedModule } from "../scripts/appliedScriptCompiler";
import { appliedGlobals, indexAppliedGlobals, resolveAppliedImport } from "../scripts/appliedScriptModules";
import { analyzeScriptApi, buildScriptApiInventory } from "../scripts/scriptApiInventory";
import type { ScreenScripts, ScriptCatalog, ScriptDynamization, ScriptEvent, ScriptModule } from "../scripts/scriptCatalog";
import { isolatableScriptHandlers, scopeApplies, scopes } from "../scripts/scriptIsolation";
import { eventActionBody } from "./eventActions";
import type { GlobalScriptOperation } from "./globalScriptEdits";
import type { ScreenEditOperation } from "./screenEdits";
import { matchesScriptBody } from "./scriptSource";

type Binding = ScriptEvent | ScriptDynamization;
type AuthorOperation = Extract<ScreenEditOperation, { op: "setEvent" | "setPropertyScript" }>;

interface AuthoredBinding {
  attachment: string;
  moduleId: string;
  modulePath: string;
  moduleKind: "event" | "trigger";
  functionName: string;
  source: string;
  imports?: readonly AuthoredImport[];
}

interface AuthoredImport {
  alias: string;
  module: string;
  source: string;
}

interface AuthoredRevision {
  moduleId: string;
  modulePath: string;
  moduleKind: "event" | "trigger" | "global";
  source: string;
  moduleName?: string;
}

interface Authorship {
  bindings: AuthoredBinding[];
  revisions: AuthoredRevision[];
}

const storagePrefix = "deifinu:project-authored-scripts:v1:";
const maxChars = 4 * 1024 * 1024;
const maxBindings = 256;
const maxRevisions = 64;
const volatile = new Map<string, Authorship>();
const empty = (): Authorship => ({ bindings: [], revisions: [] });

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isRevision(value: unknown): value is AuthoredRevision & Record<string, unknown> {
  return isRecord(value) && typeof value.moduleId === "string" && typeof value.modulePath === "string"
    && (value.moduleKind === "event" || value.moduleKind === "trigger" ||
      (value.moduleKind === "global" && typeof value.moduleName === "string")) && typeof value.source === "string";
}

function isBinding(value: unknown): value is AuthoredBinding {
  return isRevision(value) && value.moduleKind !== "global" && typeof value.attachment === "string" &&
    typeof value.functionName === "string" && (value.imports === undefined || Array.isArray(value.imports) &&
      value.imports.every((item: unknown) => isRecord(item) && typeof item.alias === "string" &&
        typeof item.module === "string" && typeof item.source === "string"));
}

function load(key: string): Authorship {
  const cached = volatile.get(key);
  if (cached) return cached;
  try {
    const raw = globalThis.localStorage.getItem(storagePrefix + key);
    if (!raw || raw.length > maxChars) return empty();
    const parsed: unknown = JSON.parse(raw);
    if (!isRecord(parsed)
      || !Array.isArray(parsed.bindings) || parsed.bindings.length > maxBindings || !parsed.bindings.every(isBinding)
      || !Array.isArray(parsed.revisions) || parsed.revisions.length > maxRevisions || !parsed.revisions.every(isRevision)) {
      return empty();
    }
    return { bindings: parsed.bindings, revisions: parsed.revisions };
  } catch {
    return empty();
  }
}

function store(key: string, value: Authorship): void {
  let encoded = JSON.stringify(value);
  // Keep the newest exact decision. Discarding an older record always fails closed.
  while (encoded.length > maxChars && value.revisions.length) {
    value.revisions.shift();
    encoded = JSON.stringify(value);
  }
  while (encoded.length > maxChars && value.bindings.length) {
    value.bindings.shift();
    encoded = JSON.stringify(value);
  }
  try {
    globalThis.localStorage.setItem(storagePrefix + key, encoded);
    volatile.delete(key);
  } catch {
    volatile.set(key, value);
  }
}

function location(screen: string, binding: Binding): string {
  const identity = [screen, binding.itemId, binding.itemPath, binding.itemType ?? null];
  return JSON.stringify("event" in binding
    ? [...identity, "event", binding.event]
    : [...identity, "property", binding.propertyPath, binding.property]);
}

function attachment(screen: string, binding: Binding): string {
  const instance = location(screen, binding);
  return "event" in binding ? instance : JSON.stringify([instance, binding.trigger]);
}

function bindingModule(catalog: ScriptCatalog, scripts: ScreenScripts, binding: Binding): ScriptModule | undefined {
  const paired = "event" in binding ? scripts.eventModule : scripts.triggerModule;
  const expectedKind = "event" in binding ? "event" : "trigger";
  const module = binding.moduleId ? catalog.modules.get(binding.moduleId) : undefined;
  return module && paired === module && module.id === binding.moduleId && module.kind === expectedKind && typeof binding.source === "string"
    && binding.source === module.functions.get(binding.functionName) ? module : undefined;
}

function matchesRevision(record: AuthoredRevision, module: ScriptModule, moduleName?: string): boolean {
  return record.moduleId === module.id && record.modulePath === module.path
    && record.moduleKind === module.kind && record.source === module.source && record.moduleName === moduleName;
}

// A source missing from the simulator can still be present on disk or in the retained bundle.
function absentBefore(catalog: ScriptCatalog, ...paths: string[]): boolean {
  if (!catalog.retainedPaths) return false;
  const targets = new Set(paths.map(path => path.toLowerCase()));
  for (const path of catalog.retainedPaths) if (targets.has(path.toLowerCase())) return false;
  return true;
}

function parsedModule(source: string): Program | undefined {
  try { return parse(source, { ecmaVersion: "latest", sourceType: "module" }); }
  catch { return undefined; }
}

function exportedFunction(statement: Program["body"][number]): FunctionDeclaration | undefined {
  return statement.type === "ExportNamedDeclaration" && statement.declaration?.type === "FunctionDeclaration"
    && statement.source == null && statement.specifiers.length === 0 ? statement.declaration : undefined;
}

function exactExport(source: string, name: string): FunctionDeclaration | undefined {
  const body = parsedModule(source)?.body;
  if (body?.length !== 1) return undefined;
  const statement = body[0]!;
  const declaration = exportedFunction(statement);
  return statement.start === 0 && statement.end === source.length && declaration?.id?.name === name ? declaration : undefined;
}

type ScriptImport = Omit<AuthoredImport, "source">;

function namespaceImports(program: Program, source: string): ReadonlyMap<string, AuthoredImport> {
  const imports = new Map<string, AuthoredImport>();
  for (const statement of program.body) {
    if (statement.type !== "ImportDeclaration" || statement.attributes?.length || statement.specifiers.length !== 1) continue;
    const specifier = statement.specifiers[0];
    if (specifier?.type === "ImportNamespaceSpecifier" && typeof statement.source.value === "string") {
      const alias = specifier.local.name;
      imports.set(alias, { alias, module: statement.source.value, source: source.slice(statement.start, statement.end) });
    }
  }
  return imports;
}

function claimImports(available: ReadonlyMap<string, AuthoredImport>, claims: readonly ScriptImport[]): AuthoredImport[] | undefined {
  const exact: AuthoredImport[] = [];
  for (const { module, alias } of claims) {
    const statement = available.get(alias);
    if (statement?.module !== module) return undefined;
    exact.push(statement);
  }
  return exact;
}

function freeHandlerNames(program: Program, functionName: string): ReadonlySet<string> {
  const handler = program.body.find(statement => exportedFunction(statement)?.id?.name === functionName);
  const names = new Set<string>();
  if (!handler) return names;
  try {
    const isolated = { ...program, body: [handler] };
    const { namesByScope, declarationIdentifiers } = scopes(isolated);
    fullAncestor(isolated, (node, _state, path) => {
      if (node.type !== "Identifier" || declarationIdentifiers.has(node)) return;
      if (!path.slice(0, -1).some((owner, index) =>
        namesByScope.get(owner)?.has(node.name) && scopeApplies(owner, path[index + 1]))) names.add(node.name);
    });
  } catch {
    // If the walker cannot inspect the whole handler, no import can be inherited safely.
    return new Set<string>();
  }
  return names;
}

/** A second Apply appends a fresh export after clearing the picker. Inherit only the previous
 * binding's exact, still-used declarations, never imports belonging to other handlers. */
function retainedEventImports(authored: Authorship, screen: string, before: ScriptCatalog, after: ScriptCatalog,
  record: AuthoredBinding, program: Program): AuthoredImport[] {
  const scripts = before.screens.get(screen);
  const matches = scripts?.events.filter(event => attachment(screen, event) === record.attachment);
  const previous = matches?.length === 1 ? matches[0] : undefined;
  if (!scripts || !previous?.source) return [];
  const prior = bindingModule(before, scripts, previous);
  const next = after.modules.get(record.moduleId);
  if (!prior || !next || prior.id !== next.id || prior.path !== next.path || prior.kind !== "event") return [];
  const expected = { ...record, functionName: previous.functionName, source: previous.source };
  const claims = authored.bindings.filter(saved => sameBinding(saved, expected));
  const approved = claims.length === 1 ? claims[0]?.imports : undefined;
  if (!approved?.length) return [];
  const oldProgram = parsedModule(prior.source);
  if (!oldProgram) return [];
  const original = namespaceImports(oldProgram, prior.source);
  const current = namespaceImports(program, next.source);
  const used = freeHandlerNames(program, record.functionName);
  return approved.filter(({ alias, source, module }) => {
    if (!used.has(alias) || record.imports?.some(pending => pending.alias === alias) ||
      original.get(alias)?.source !== source || current.get(alias)?.source !== source ||
      original.get(alias)?.module !== module || current.get(alias)?.module !== module) return false;
    const oldTarget = resolveAppliedImport(before, prior, module);
    const target = resolveAppliedImport(after, next, module);
    return !!oldTarget && !!target && oldTarget.path === target.path && oldTarget.source === target.source &&
      authored.revisions.some(revision => matchesRevision(revision, target, module));
  });
}

function extendsAuthoredModule(prior: ScriptModule | undefined, next: ScriptModule, program: Program,
  functionName: string, addedImports: readonly AuthoredImport[]): boolean {
  if (!prior || next.source.startsWith(prior.source)) return true;
  const previous = parsedModule(prior.source);
  if (!previous) return false;
  const existing = new Set(previous.body.map(({ start, end }) => prior.source.slice(start, end)));
  const additions = new Set(addedImports.map(({ source }) => source).filter((source) => !existing.has(source)));
  const base = program.body.filter((statement) => exportedFunction(statement)?.id?.name !== functionName &&
    !additions.has(next.source.slice(statement.start, statement.end)));
  return base.length === previous.body.length && base.every(({ start, end }, index) => {
    const old = previous.body[index]!;
    return next.source.slice(start, end) === prior.source.slice(old.start, old.end);
  });
}

export function submittedScriptBody(operation: ScreenEditOperation): string | undefined {
  if (operation.op === "setPropertyScript") return operation.script;
  if (operation.op !== "setEvent" || !operation.action || operation.action.kind === "existing") return undefined;
  return operation.action.kind === "script" ? operation.action.script : eventActionBody(operation.action);
}

function selectedBinding(binding: Binding, operation: AuthorOperation): boolean {
  if (binding.itemPath.at(-1) !== operation.item ||
    (operation.layer !== undefined && binding.itemPath[1] !== operation.layer)) return false;
  if (operation.op === "setEvent") return "event" in binding && binding.event === operation.event;
  return !("event" in binding) && binding.property === operation.property && binding.propertyPath.length === 1
    && binding.propertyPath[0] === operation.property && binding.trigger.kind === "automatic";
}

/** Call only after publishing a successful, explicitly authored single panel operation. */
export function recordAuthoredProjectScript(
  recoveryKey: string, screenSourcePath: string, operation: ScreenEditOperation, before: ScriptCatalog, after: ScriptCatalog,
): void {
  if (!recoveryKey || (operation.op !== "setEvent" && operation.op !== "setPropertyScript")) return;
  const body = submittedScriptBody(operation);
  if (body === undefined) return;
  const scripts = after.screens.get(screenSourcePath);
  if (!scripts) return;
  const candidates = [...scripts.events, ...scripts.dynamizations].filter((binding) => selectedBinding(binding, operation));
  const binding = candidates.length === 1 ? candidates[0] : undefined;
  if (!binding?.source || binding.source.length > maxChars) return;
  const old = before.screens.get(screenSourcePath);
  if ([...(old?.events ?? []), ...(old?.dynamizations ?? [])].some((previous) =>
    attachment(screenSourcePath, previous) === attachment(screenSourcePath, binding) &&
    previous.moduleId === binding.moduleId && previous.functionName === binding.functionName &&
    previous.source === binding.source)) return;
  const module = bindingModule(after, scripts, binding);
  const prior = module ? before.modules.get(module.id) : undefined;
  if (!module || prior?.functions.has(binding.functionName) || (!prior && !absentBefore(before, module.path))) return;
  const declaration = exactExport(binding.source, binding.functionName);
  if (!declaration) return;
  const savedBody = binding.source.slice(declaration.body.start + 1, declaration.body.end - 1);
  if (!matchesScriptBody(savedBody, body)) return;
  const program = parsedModule(module.source);
  if (!program) return;
  const claims = operation.op === "setEvent" && operation.action?.kind === "script" ? operation.action.imports ?? [] : [];
  const imports = claimImports(namespaceImports(program, module.source), claims);
  if (!imports) return;

  const authored = load(recoveryKey);
  const record: AuthoredBinding = {
    attachment: attachment(screenSourcePath, binding), moduleId: module.id, modulePath: module.path,
    moduleKind: "event" in binding ? "event" : "trigger", functionName: binding.functionName, source: binding.source,
  };
  if (operation.op === "setEvent" && operation.action?.kind === "script") {
    const retained = retainedEventImports(authored, screenSourcePath, before, after, { ...record, imports }, program);
    imports.push(...retained);
  }
  if (imports.length) record.imports = imports;
  const fresh = !prior || authored.revisions.some((version) => matchesRevision(version, prior));
  const revisions = authored.revisions.filter((version) => !matchesRevision(version, module));
  if (fresh && module.source.length <= maxChars && extendsAuthoredModule(prior, module, program, binding.functionName, imports)) {
    revisions.push({ moduleId: module.id, modulePath: module.path, moduleKind: record.moduleKind, source: module.source });
  }
  store(recoveryKey, {
    bindings: [...authored.bindings.filter((saved) => !sameBinding(saved, record) ||
      JSON.stringify(saved.imports) !== JSON.stringify(record.imports)), record].slice(-maxBindings),
    revisions: revisions.slice(-maxRevisions),
  });
}

/** Record an explicit app create, edit, or rename whose exact resulting JavaScript is in the preview. */
export function recordAuthoredGlobalScript(recoveryKey: string, claimedSources: Readonly<Record<string, string | null>>,
  before: ScriptCatalog, after: ScriptCatalog, operation?: GlobalScriptOperation): void {
  if (!recoveryKey) return;
  const authored = load(recoveryKey);
  const revisions = [...authored.revisions];
  const bindings = [...authored.bindings];
  const renaming = operation?.op === "renameGlobalFunction" || operation?.op === "renameGlobalScript";
  const targetPath = operation?.op === "renameGlobalScript" ? operation.path.slice(0, -".hmi.yml".length) + ".hmi.js" : undefined;
  const oldModule = appliedGlobals(before).find(([, module]) => module.path === targetPath && claimedSources[module.path] === null);
  for (const [moduleName, module] of appliedGlobals(after)) {
    if (module.kind !== "global" || after.modules.get(module.id) !== module || !Object.hasOwn(claimedSources, module.path) ||
      claimedSources[module.path] !== module.source || module.source.length > maxChars || !parsedModule(module.source)) continue;
    const moved = operation?.op === "renameGlobalScript" && moduleName === operation.name && oldModule &&
      module.path === operation.path.slice(0, operation.path.lastIndexOf("/") + 1) + `${operation.name}.hmi.js` ? oldModule : undefined;
    const prior = moved?.[1] ?? before.modules.get(module.id);
    if (!prior && (operation?.op !== "createGlobalScript" || operation.name !== moduleName ||
      module.path !== `${operation.directory}/${operation.name}.hmi.js` ||
      !absentBefore(before, module.path, `${operation.directory}/${operation.name}.hmi.yml`))) continue;
    if ((!moved && prior?.source === module.source) ||
      (prior && !authored.revisions.some((record) => matchesRevision(record, prior, moved?.[0] ?? moduleName)))) continue;
    if (!revisions.some((record) => matchesRevision(record, module, moduleName))) {
      revisions.push({ moduleId: module.id, modulePath: module.path, moduleKind: "global", moduleName, source: module.source });
    }
  }
  if (renaming) retainRenamedHandlers(before, after, claimedSources, authored, { bindings, revisions },
    operation.op === "renameGlobalScript" && oldModule ? [oldModule[0], operation.name] : undefined);
  if (revisions.length !== authored.revisions.length || bindings.length !== authored.bindings.length) {
    store(recoveryKey, { bindings: bindings.slice(-maxBindings), revisions: revisions.slice(-maxRevisions) });
  }
}

function retainRenamedHandlers(before: ScriptCatalog, after: ScriptCatalog,
  claimedSources: Readonly<Record<string, string | null>>, authored: Authorship, updated: Authorship,
  renamedModule?: readonly [string, string]): void {
  for (const [screenPath, scripts] of after.screens) {
    const prior = before.screens.get(screenPath);
    if (!prior) continue;
    for (const module of [scripts.eventModule, scripts.triggerModule]) {
      if (!module || (module.kind !== "event" && module.kind !== "trigger") ||
        module.source.length > maxChars || !Object.hasOwn(claimedSources, module.path) ||
        claimedSources[module.path] !== module.source) continue;
      const previous = before.modules.get(module.id);
      if (!previous || !authored.revisions.some((record) => matchesRevision(record, previous))) continue;
      const program = parsedModule(module.source);
      const oldProgram = parsedModule(previous.source);
      if (!program || !oldProgram) continue;
      const available = namespaceImports(program, module.source);
      const oldAvailable = namespaceImports(oldProgram, previous.source);
      for (const record of authored.bindings) {
        if (record.moduleId !== module.id || record.modulePath !== module.path || record.moduleKind !== module.kind) continue;
        const find = (catalog: ScriptCatalog, input: ScreenScripts, expected: ScriptModule) =>
          [...input.events, ...input.dynamizations].filter((binding) => attachment(screenPath, binding) === record.attachment &&
            binding.functionName === record.functionName && bindingModule(catalog, input, binding) === expected);
        const old = find(before, prior, previous);
        const next = find(after, scripts, module);
        const source = next[0]?.source;
        if (old.length !== 1 || old[0]?.source !== record.source || next.length !== 1 || !source ||
          !exactExport(source, record.functionName) || !(record.imports ?? []).every((claim) =>
            oldAvailable.get(claim.alias)?.source === claim.source && oldAvailable.get(claim.alias)?.module === claim.module)) continue;
        const imports = claimImports(available, (record.imports ?? []).map(({ alias, module: specifier }) => ({
          alias, module: renamedModule && specifier === renamedModule[0] ? renamedModule[1] : specifier,
        })));
        if (!imports) continue;
        const replacement = { ...record, source, ...(imports.length > 0 && { imports }) };
        if (!updated.bindings.some((binding) => sameBinding(binding, replacement) &&
          JSON.stringify(binding.imports) === JSON.stringify(replacement.imports))) updated.bindings.push(replacement);
      }
      if (!updated.revisions.some((record) => matchesRevision(record, module))) {
        updated.revisions.push({ moduleId: module.id, modulePath: module.path,
          moduleKind: module.kind, source: module.source });
      }
    }
  }
}

function authorizeGlobals(catalog: ScriptCatalog, authored: Authorship): Map<string, ScriptModule> {
  const globals = new Map<string, ScriptModule>();
  const requirements = new Map<string, readonly string[]>();
  for (const [name, module] of appliedGlobals(catalog)) {
    if (resolveAppliedImport(catalog, module, name) !== module ||
      !authored.revisions.some(record => matchesRevision(record, module, name))) continue;
    try {
      const compiled = compileAppliedModule(catalog, module);
      if (compiled.dynamicDependencies.length > 0) continue;
      parse(compiled.source, { ecmaVersion: "latest", sourceType: "module" });
      globals.set(module.id, module);
      requirements.set(module.id, compiled.dependencies);
    } catch { /* An unsupported module cannot authorize its callers. */ }
  }
  for (;;) {
    let pruned = false;
    for (const id of globals.keys()) {
      if (!requirements.get(id)?.every(dependency => globals.has(dependency))) {
        globals.delete(id);
        pruned = true;
      }
    }
    if (!pruned) return globals;
  }
}

function sameBinding(left: AuthoredBinding, right: AuthoredBinding): boolean {
  return left.attachment === right.attachment && left.moduleId === right.moduleId && left.modulePath === right.modulePath
    && left.moduleKind === right.moduleKind && left.functionName === right.functionName && left.source === right.source;
}

export function authorizeProjectScripts(
  catalog: ScriptCatalog, recoveryKey: string,
): { catalog: ScriptCatalog; hasUnapproved: boolean } {
  const authored = recoveryKey ? load(recoveryKey) : empty();
  const trusted = authorizeGlobals(catalog, authored);
  const modules = new Map(trusted);
  const allGlobals = appliedGlobals(catalog);
  const index = indexAppliedGlobals(allGlobals.flatMap(([name, module]) =>
    trusted.get(module.id) === module ? [{ name, module, path: module.path }] : []));
  const candidates = new Map<string, Map<string, AuthoredBinding[]>>();
  const retained = new Map<string, { events: ScriptEvent[]; dynamizations: ScriptDynamization[] }>();
  const approvals = new Map<string, AuthoredBinding[]>();
  for (const record of authored.bindings) {
    const matches = approvals.get(record.attachment) ?? [];
    matches.push(record);
    approvals.set(record.attachment, matches);
  }
  let hasUnapproved = catalog.diagnostics.some(({ code, path }) => code !== "orphan-script-module" || !trusted.has(path)) ||
    allGlobals.length !== trusted.size ||
    [...catalog.faceplates.values()].some((faceplate) => faceplate.module || faceplate.events.length || faceplate.dynamizations?.length);

  for (const [screen, scripts] of catalog.screens) {
    const unique = new Map<string, number>();
    for (const binding of [...scripts.events, ...scripts.dynamizations]) {
      const key = location(screen, binding);
      unique.set(key, (unique.get(key) ?? 0) + 1);
    }
    function permitted(binding: Binding): boolean {
      const key = attachment(screen, binding);
      const module = bindingModule(catalog, scripts, binding);
      if (!module || unique.get(location(screen, binding)) !== 1 || !binding.source) return false;
      const expected: AuthoredBinding = {
        attachment: key, moduleId: module.id, modulePath: module.path,
        moduleKind: "event" in binding ? "event" : "trigger", functionName: binding.functionName, source: binding.source,
      };
      const claims = approvals.get(key)?.filter((record) => sameBinding(record, expected));
      if (!claims?.length || !exactExport(binding.source, binding.functionName)) return false;
      const functions = candidates.get(module.id) ?? new Map<string, AuthoredBinding[]>();
      functions.set(binding.functionName, claims);
      candidates.set(module.id, functions);
      return true;
    }
    const events = scripts.events.filter(permitted);
    const dynamizations = scripts.dynamizations.filter(permitted);
    if (events.length !== scripts.events.length || dynamizations.length !== scripts.dynamizations.length) hasUnapproved = true;
    if (events.length || dynamizations.length) retained.set(screen, { events, dynamizations });
  }

  const roles = new Set<string>();
  for (const module of trusted.values()) for (const report of module.api) for (const role of report.roleNames ?? []) roles.add(role);
  for (const [id, module] of catalog.modules) {
    if (modules.has(id)) continue;
    const claimed = candidates.get(id);
    if (!claimed?.size) {
      hasUnapproved = true;
      continue;
    }
    const program = parsedModule(module.source);
    if (!program) {
      hasUnapproved = true;
      continue;
    }
    const available = namespaceImports(program, module.source);
    const bindings = new Map<string, AuthoredBinding>();
    const byHandler = new Map<string, ReadonlySet<string>>();
    // Resolve against the full applied catalog first. Removing untrusted code must never disambiguate a name.
    const resolve = (name: string) => {
      const target = resolveAppliedImport(catalog, module, name);
      return target && trusted.get(target.id) === target ? target.id : undefined;
    };
    for (const [name, claims] of claimed) {
      const verified = claims.find((record) => (record.imports ?? []).every(({ module: specifier, alias, source }) =>
        resolve(specifier) !== undefined && available.get(alias)?.source === source && available.get(alias)?.module === specifier));
      if (!verified) continue;
      bindings.set(name, verified);
      byHandler.set(name, new Set(verified.imports?.map(({ source }) => source)));
    }
    const surviving = isolatableScriptHandlers(module, new Set(bindings.keys()), { byHandler, resolve });
    const functions = new Map([...bindings].filter(([name]) => surviving.has(name)).map(([name, { source }]) => [name, source]));
    if (functions.size !== claimed.size) hasUnapproved = true;
    if (functions.size === 0) continue;
    const imports = new Map<string, string>();
    for (const name of functions.keys()) for (const statement of bindings.get(name)?.imports ?? []) {
      imports.set(statement.source, statement.module);
    }
    if (!authored.revisions.some((record) => matchesRevision(record, module)) ||
      program.body.length !== functions.size + imports.size || program.body.some((statement) => {
        const exact = module.source.slice(statement.start, statement.end);
        if (statement.type === "ImportDeclaration") return !imports.has(exact);
        const name = exportedFunction(statement)?.id?.name;
        return name === undefined || functions.get(name) !== exact;
      })) hasUnapproved = true;
    // Keep the relative order of imports, since imported global modules can perform initialization.
    const retainedImports = program.body.flatMap((statement) => {
      const exact = module.source.slice(statement.start, statement.end);
      return imports.has(exact) ? [exact] : [];
    });
    const source = [...retainedImports, ...functions.values()].join("\n");
    const safeProgram = parsedModule(source);
    if (!safeProgram) {
      hasUnapproved = true;
      continue;
    }
    const api = analyzeScriptApi(safeProgram, "screen");
    for (const report of api) for (const role of report.roleNames ?? []) roles.add(role);
    modules.set(id, { ...module, source, functions, imports: [...new Set(retainedImports.map((text) => imports.get(text)!))], api });
  }
  const screens = new Map<string, ScreenScripts>();
  const includesBinding = ({ moduleId, functionName }: Binding) =>
    moduleId !== undefined && modules.get(moduleId)?.functions.has(functionName) === true;
  for (const [path, scripts] of retained) {
    const original = catalog.screens.get(path);
    const eventModule = original?.eventModule && modules.get(original.eventModule.id);
    const triggerModule = original?.triggerModule && modules.get(original.triggerModule.id);
    const events = scripts.events.filter(includesBinding);
    const dynamizations = scripts.dynamizations.filter(includesBinding);
    screens.set(path, { events, dynamizations, ...(eventModule && { eventModule }), ...(triggerModule && { triggerModule }) });
  }
  const authorized = { screens, modules, faceplates: new Map<string, never>(), ...index };
  return {
    catalog: { ...authorized, diagnostics: [], roleNames: [...roles].sort(), apiInventory: buildScriptApiInventory(authorized) },
    hasUnapproved,
  };
}
