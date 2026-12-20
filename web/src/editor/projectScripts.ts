import { parse, type FunctionDeclaration, type Program } from "acorn";
import { analyzeScriptApi, buildScriptApiInventory } from "../scripts/scriptApiInventory";
import type { ScreenScripts, ScriptCatalog, ScriptDynamization, ScriptEvent, ScriptModule } from "../scripts/scriptCatalog";
import { isolatableScriptHandlers } from "../scripts/scriptIsolation";
import { eventActionBody } from "./eventActions";
import type { ScreenEditOperation } from "./screenEdits";

type Binding = ScriptEvent | ScriptDynamization;
type AuthorOperation = Extract<ScreenEditOperation, { op: "setEvent" | "setPropertyScript" }>;

interface AuthoredBinding {
  attachment: string;
  moduleId: string;
  modulePath: string;
  moduleKind: "event" | "trigger";
  functionName: string;
  source: string;
}

interface AuthoredRevision {
  moduleId: string;
  modulePath: string;
  moduleKind: "event" | "trigger";
  source: string;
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
    && (value.moduleKind === "event" || value.moduleKind === "trigger") && typeof value.source === "string";
}

function isBinding(value: unknown): value is AuthoredBinding {
  return isRevision(value) && typeof value.attachment === "string" && typeof value.functionName === "string";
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

function matchesRevision(record: AuthoredRevision, module: ScriptModule): boolean {
  return record.moduleId === module.id && record.modulePath === module.path
    && record.moduleKind === module.kind && record.source === module.source;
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

function submittedBody(operation: ScreenEditOperation): string | undefined {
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
  const body = submittedBody(operation);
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
  if (!module || prior?.functions.has(binding.functionName)) return;
  const declaration = exactExport(binding.source, binding.functionName);
  if (!declaration) return;
  const savedBody = binding.source.slice(declaration.body.start + 1, declaration.body.end - 1);
  if (!["\n", "\r\n", "\r"].some((newline) => savedBody === newline + body + newline)) return;

  const authored = load(recoveryKey);
  const record: AuthoredBinding = {
    attachment: attachment(screenSourcePath, binding), moduleId: module.id, modulePath: module.path,
    moduleKind: "event" in binding ? "event" : "trigger", functionName: binding.functionName, source: binding.source,
  };
  const fresh = !prior || authored.revisions.some((version) => matchesRevision(version, prior));
  const revisions = authored.revisions.filter((version) => !matchesRevision(version, module));
  if (fresh && module.source.length <= maxChars && module.source.startsWith(prior?.source ?? "")) {
    revisions.push({ moduleId: module.id, modulePath: module.path, moduleKind: record.moduleKind, source: module.source });
  }
  store(recoveryKey, {
    bindings: [...authored.bindings.filter((saved) => !sameBinding(saved, record)), record].slice(-maxBindings),
    revisions: revisions.slice(-maxRevisions),
  });
}

function sameBinding(left: AuthoredBinding, right: AuthoredBinding): boolean {
  return left.attachment === right.attachment && left.moduleId === right.moduleId && left.modulePath === right.modulePath
    && left.moduleKind === right.moduleKind && left.functionName === right.functionName && left.source === right.source;
}

export function authorizeProjectScripts(
  catalog: ScriptCatalog, recoveryKey: string,
): { catalog: ScriptCatalog; hasUnapproved: boolean } {
  const authored = recoveryKey ? load(recoveryKey) : empty();
  const candidates = new Map<string, Map<string, string>>();
  const retained = new Map<string, { events: ScriptEvent[]; dynamizations: ScriptDynamization[] }>();
  const approvals = new Map<string, AuthoredBinding[]>();
  for (const record of authored.bindings) {
    const matches = approvals.get(record.attachment) ?? [];
    matches.push(record);
    approvals.set(record.attachment, matches);
  }
  let hasUnapproved = catalog.diagnostics.length > 0 || catalog.globals.size > 0 ||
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
      if (!approvals.get(key)?.some((record) => sameBinding(record, expected))
        || !exactExport(binding.source, binding.functionName)) return false;
      const functions = candidates.get(module.id) ?? new Map<string, string>();
      functions.set(binding.functionName, binding.source);
      candidates.set(module.id, functions);
      return true;
    }
    const events = scripts.events.filter(permitted);
    const dynamizations = scripts.dynamizations.filter(permitted);
    if (events.length !== scripts.events.length || dynamizations.length !== scripts.dynamizations.length) hasUnapproved = true;
    if (events.length || dynamizations.length) retained.set(screen, { events, dynamizations });
  }

  const modules = new Map<string, ScriptModule>();
  const roles = new Set<string>();
  for (const [id, module] of catalog.modules) {
    const claimed = candidates.get(id);
    if (!claimed?.size) {
      hasUnapproved = true;
      continue;
    }
    const surviving = isolatableScriptHandlers(module, new Set(claimed.keys()));
    const functions = new Map([...claimed].filter(([name]) => surviving.has(name)));
    if (functions.size !== claimed.size) hasUnapproved = true;
    if (functions.size === 0) continue;
    const program = parsedModule(module.source);
    if (!authored.revisions.some((record) => matchesRevision(record, module)) || !program
      || program.body.length !== functions.size || program.body.some((statement) => {
        const name = exportedFunction(statement)?.id?.name;
        return name === undefined || functions.get(name) !== module.source.slice(statement.start, statement.end);
      })) hasUnapproved = true;
    const source = [...functions.values()].join("\n");
    const safeProgram = parsedModule(source);
    if (!safeProgram) {
      hasUnapproved = true;
      continue;
    }
    const api = analyzeScriptApi(safeProgram, "screen");
    for (const report of api) for (const role of report.roleNames ?? []) roles.add(role);
    modules.set(id, { ...module, source, functions, imports: [], api });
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
  const authorized: Pick<ScriptCatalog, "screens" | "modules" | "faceplates" | "globals"> = {
    screens, modules, faceplates: new Map(), globals: new Map(),
  };
  return {
    catalog: { ...authorized, diagnostics: [], roleNames: [...roles].sort(), apiInventory: buildScriptApiInventory(authorized) },
    hasUnapproved,
  };
}
