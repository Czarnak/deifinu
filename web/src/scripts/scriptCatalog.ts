import { parse } from "acorn";
import { parseDocument } from "yaml";
import type { BundleEntry, BundleFaceplate, BundleSourceDiagnostic } from "../bundle/types";
import type { Bundle, ScreenView } from "../generated/types";
import { record, stringValue } from "../render/normalize/values";
import { indexAppliedGlobals, resolveAppliedImport, type GlobalDeclaration } from "./appliedScriptModules";
import { normalizeFaceplateScripts } from "./faceplateScripts";
import { isSceneEvent, readInterfaceEvents, type InterfaceEvent } from "./faceplateEvents";
import {
  analyzeScriptApi, buildScriptApiInventory, scriptTagDependencyLookup, type ScriptApiInventory, type ScriptApiReport,
} from "./scriptApiInventory";

const screenSuffix = ".screen.hmi.yml";
const javascriptSuffix = ".hmi.js";
const eventCompanion = "VirtualEventModule";
const triggerCompanion = "VirtualTriggerModule";
const maxFileSize = 16 * 1024 * 1024;
const maxSourceSize = 64 * 1024 * 1024;

export interface ScriptModule {
  id: string;
  path: string;
  kind: "event" | "trigger" | "faceplate" | "global";
  source: string;
  functions: ReadonlyMap<string, string>;
  imports: readonly string[];
  api: readonly ScriptApiReport[];
}

interface ScriptTarget {
  itemId: string;
  itemPath: readonly string[];
  itemType?: string;
  functionName: string;
  moduleId?: string;
  source?: string;
}

export interface ScriptEvent extends ScriptTarget {
  event: string;
}

export type ScriptTrigger =
  | { kind: "automatic"; staticTags?: readonly string[] }
  | { kind: "cyclic"; cycle: string }
  | { kind: "tag"; tags: readonly string[] }
  | { kind: "unknown" };

export interface ScriptDynamization extends ScriptTarget {
  property: string;
  propertyPath: readonly string[];
  trigger: ScriptTrigger;
}

export interface ScreenScripts {
  eventModule?: ScriptModule;
  triggerModule?: ScriptModule;
  events: readonly ScriptEvent[];
  dynamizations: readonly ScriptDynamization[];
}

export interface FaceplateScripts {
  module?: ScriptModule;
  rootItemId: string;
  interfaceEvents?: readonly InterfaceEvent[];
  events: readonly ScriptEvent[];
  dynamizations?: readonly ScriptDynamization[];
}

export interface ScriptDiagnostic extends BundleSourceDiagnostic {
  code: "unreadable-script-source" | "invalid-script-module" | "ambiguous-script-module" |
    "missing-script-function" | "orphan-script-module";
}

export interface ScriptCatalog {
  /** Source paths known before simulator size limits, read errors and parsing excluded entries. */
  retainedPaths?: ReadonlySet<string>;
  screens: ReadonlyMap<string, ScreenScripts>;
  faceplates: ReadonlyMap<string, FaceplateScripts>;
  globals: ReadonlyMap<string, ScriptModule>;
  globalsByDevice?: ReadonlyMap<string, ReadonlyMap<string, ScriptModule>>;
  modules: ReadonlyMap<string, ScriptModule>;
  diagnostics: readonly ScriptDiagnostic[];
  apiInventory: ScriptApiInventory;
  roleNames: readonly string[];
}

function parseModule(id: string, path: string, kind: ScriptModule["kind"], source: string,
  diagnostics: ScriptDiagnostic[]): ScriptModule {
  const functions = new Map<string, string>();
  const imports = new Set<string>();
  let api: readonly ScriptApiReport[] = [];
  try {
    const ast = parse(source, { ecmaVersion: "latest", sourceType: "module" });
    const declarations = new Map<string, string>();
    for (const statement of ast.body) {
      const declaration = statement.type === "ExportNamedDeclaration" ? statement.declaration : statement;
      if (declaration?.type === "FunctionDeclaration" && declaration.id) {
        const name = declaration.id.name;
        const code = source.slice(statement.start, statement.end);
        declarations.set(name, code);
        if (statement.type === "ExportNamedDeclaration") functions.set(name, code);
      }
      if (statement.type === "ImportDeclaration" || statement.type === "ExportAllDeclaration" ||
        statement.type === "ExportNamedDeclaration") {
        if (typeof statement.source?.value === "string") imports.add(statement.source.value);
      }
    }
    for (const statement of ast.body) {
      if (statement.type !== "ExportNamedDeclaration" || statement.source) continue;
      for (const { local, exported } of statement.specifiers) {
        const name = exported.type === "Identifier" ? exported.name : exported.value;
        const code = local.type === "Identifier" ? declarations.get(local.name) : undefined;
        if (typeof name === "string" && code !== undefined) functions.set(name, code);
      }
    }
    api = analyzeScriptApi(ast, kind === "event" || kind === "trigger" ? "screen" : kind);
  } catch {
    diagnostics.push({ code: "invalid-script-module", path, message: "Could not parse JavaScript module." });
  }
  return { id, path, kind, source, functions, imports: [...imports], api };
}

function filenameIndex(paths: readonly string[]) {
  const index = new Map<string, string | undefined>();
  for (const path of new Set(paths)) {
    const key = path.toLowerCase();
    index.set(key, index.has(key) ? undefined : path);
  }
  return index;
}

function cleanProperty(name: string) {
  return name.replace(/^\./, "");
}

function triggerOf(binding: Readonly<Record<string, unknown>>): ScriptTrigger {
  if ((binding.TagTriggerMode ?? binding.tagTriggerMode) === "Automatic") return { kind: "automatic" };
  const tags = new Set<string>();
  const raw = binding.Triggers ?? binding.triggers;
  for (const value of Array.isArray(raw) ? raw : Object.values(record(raw) ?? {})) {
    const trigger = record(value);
    const cycle = stringValue(trigger?.Cycle ?? trigger?.cycle);
    if (cycle) return { kind: "cyclic", cycle };
    const tag = stringValue(trigger?.Tag ?? trigger?.TagName ?? trigger?.tag ?? trigger?.tagName);
    if (tag) tags.add(tag);
  }
  return tags.size > 0 ? { kind: "tag", tags: [...tags] } : { kind: "unknown" };
}

function target(path: string, itemId: string, itemPath: readonly string[], reference: unknown,
  module: ScriptModule | undefined, diagnostics: ScriptDiagnostic[], inline?: string): ScriptTarget {
  const qualifiedName = stringValue(reference) ?? "";
  const functionName = qualifiedName.slice(qualifiedName.indexOf(".") + 1);
  const declaredSource = module?.functions.get(functionName);
  if (declaredSource === undefined) {
    diagnostics.push({ code: "missing-script-function", path, message: `Missing JavaScript function for ${
      itemPath.join(" / ")}${qualifiedName ? ` (${qualifiedName})` : ""}.` });
  }
  const source = declaredSource ?? inline;
  return { itemId, itemPath, functionName, ...(module ? { moduleId: module.id } : {}),
    ...(source !== undefined ? { source } : {}) };
}

function scriptBindingModule(reference: unknown, fallback: ScriptModule | undefined,
  eventModule: ScriptModule | undefined, triggerModule: ScriptModule | undefined): ScriptModule | undefined {
  const name = stringValue(reference) ?? "";
  if (name.startsWith(`${eventCompanion}.`)) return eventModule;
  if (name.startsWith(`${triggerCompanion}.`)) return triggerModule;
  return name.includes(".") ? undefined : fallback;
}

function screenScripts(screen: ScreenView, eventModule: ScriptModule | undefined,
  triggerModule: ScriptModule | undefined, diagnostics: ScriptDiagnostic[]): ScreenScripts {
  const events: ScriptEvent[] = [];
  const dynamizations: ScriptDynamization[] = [];
  function visit(node: ScreenView["root"], parent: readonly string[]) {
    const itemPath = [...parent, node.name];
    const stack = [Object.entries(node.properties).values()];
    const prefix: string[] = [];
    // Unknown property records may be deeply nested. Keep one path and only copy it for a match.
    while (stack.length > 0) {
      const entry = stack.at(-1)?.next();
      if (!entry || entry.done) {
        stack.pop();
        prefix.pop();
        continue;
      }
      const [key, raw] = entry.value;
      const value = record(raw);
      if (!value) continue;
      if (key === "EventHandlers") {
        for (const [name, rawHandler] of Object.entries(value)) {
          const handler = record(rawHandler);
          if (!handler || (handler.ObjectType !== "HmiScriptEventHandler" && typeof handler.Script !== "string")) continue;
          const module = scriptBindingModule(handler.Script, eventModule, eventModule, triggerModule);
          events.push({ event: cleanProperty(stringValue(handler.EventName) ?? name), itemType: node.objectType,
            ...target(screen.sourcePath, node.id, itemPath, handler.Script, module, diagnostics) });
        }
      } else if (key === "Dynamics") {
        for (const [name, rawBinding] of Object.entries(value)) {
          const binding = record(rawBinding);
          if (binding?.ObjectType !== "HmiScriptDynamic") continue;
          const property = cleanProperty(stringValue(binding.Property) ?? name);
          const module = scriptBindingModule(binding.Script, triggerModule, eventModule, triggerModule);
          dynamizations.push({ property, propertyPath: [...prefix, property], trigger: triggerOf(binding), itemType: node.objectType,
            ...target(screen.sourcePath, node.id, itemPath, binding.Script, module, diagnostics) });
        }
      } else {
        prefix.push(cleanProperty(key));
        stack.push(Object.entries(value).values());
      }
    }
    for (const child of node.children) visit(child, itemPath);
  }
  visit(screen.root, []);
  return { events, dynamizations, ...(eventModule ? { eventModule } : {}), ...(triggerModule ? { triggerModule } : {}) };
}

function compiledEventName(event: { eventName?: string | null; eventId?: string | null; propertyId?: string | null },
  functionName: string, fallback: string): string {
  // Named RDF events are identifiers, including any leading "On". Only legacy
  // captures without an authoritative ID may rely on a handler naming convention.
  if (event.eventId === "Unknown" && event.eventName) return event.eventName;
  if (event.eventId && isSceneEvent(event.eventId)) return event.eventId;
  const named = event.eventName?.replace(/^\.?On/, "");
  const suffix = /_On([A-Za-z]+)$/.exec(functionName)?.[1];
  return named || suffix || event.eventId || event.propertyId || fallback;
}

function identityKey(objectId: unknown, elementId: unknown): string | undefined {
  return typeof objectId === "number" && typeof elementId === "number" ? `${objectId}:${elementId}` : undefined;
}

function faceplateScripts(path: string, faceplate: BundleFaceplate, diagnostics: ScriptDiagnostic[]): FaceplateScripts {
  const { modules, elements } = normalizeFaceplateScripts(faceplate.definition);
  const sections = new Set<string>();
  const declared = new Set<string>();
  const bySource = new Map<string, string>();
  const byIdentity = new Map<string, string | undefined>();

  for (const module of modules) {
    if (module.globalSection) sections.add(module.globalSection.trim());
    for (const script of module.scripts) {
      if (!script.code || !script.functionName) continue;
      const code = script.code.trim();
      declared.add(code);
      bySource.set(code, script.functionName);
      const key = identityKey(module.objectID, script.elementID);
      if (key) byIdentity.set(key, byIdentity.has(key) ? undefined : script.functionName);
    }
  }

  const inline = new Set<string>();
  const dynamizationSources: { itemId: string; itemPath: readonly string[]; property: string;
    binding: Readonly<Record<string, unknown>>; handlerKey: string | undefined; source: string | undefined }[] = [];
  const eventSources = elements.map(({ element, index, events }) => {
    const id = element.elementId;
    const itemId = index === null ? path :
      (typeof id === "string" && id !== "" || typeof id === "number" && Number.isSafeInteger(id) ? String(id) : `item-${index}`);
    const name = stringValue(record(element.properties)?.Name) ?? itemId;
    const itemPath = index === null ? [faceplate.reference.type] : [faceplate.reference.type, name];
    const supported = events.filter((event) => {
      const handler = event.eventHandler;
      // Unsupported RDF events retain their handler ID but omit the inline copy.
      const unsupportedLink = event.eventType === null && handler;
      if (event.eventType !== "Script" && !event.script && !unsupportedLink) return false;
      const key = identityKey(handler?.objectId, handler?.elementId);
      // The RDF producer emits unmapped IDs as decimal strings. Never recover
      // an unsupported event or a broken module link from a function suffix.
      if ((event.eventType !== undefined && event.eventType !== "Script") ||
          /^\d+$/.test(event.eventId ?? "") ||
          (event.eventId === "Unknown" && (!event.eventName || isSceneEvent(event.eventName))) ||
          (event.flags !== undefined && event.flags !== 0) ||
          (handler && (!key || !byIdentity.get(key) || (handler.flags !== undefined && handler.flags !== 7) ||
            (handler.systemId !== undefined && handler.systemId !== 0xffff_ffff)))) {
        diagnostics.push({ code: "missing-script-function", path,
          message: `Unsupported compiled event or invalid handler link for ${itemPath.join(" / ")}.` });
        return false;
      }
      const code = event.script?.trim();
      if (code && !key && !declared.has(code)) inline.add(code);
      return true;
    });
    for (const [property, raw] of Object.entries(element.dynamics ?? {})) {
      const definition = record(raw);
      if (definition?.dynamicType !== "ScriptDynamic" && definition?.dynamicType !== "HmiScriptDynamic") continue;
      const binding = record(definition.scriptDynamic) ?? definition;
      const reference = record(binding.scriptHandler ?? binding.script);
      const handlerKey = identityKey(reference?.objectId, reference?.elementId);
      const code = stringValue(binding.script)?.trim();
      if (code && !(handlerKey && byIdentity.has(handlerKey)) && !declared.has(code)) inline.add(code);
      dynamizationSources.push({ itemId, itemPath, property, binding, handlerKey, source: code });
    }
    return { itemId, itemPath, events: supported };
  });
  const source = [...sections, ...declared, ...inline].join("\n");
  const module = source ? parseModule(path, path, "faceplate", source, diagnostics) : undefined;
  for (const [name, code] of module?.functions ?? []) bySource.set(code.trim(), name);

  const events = eventSources.flatMap(({ itemId, itemPath, events }) => {
    return events.flatMap((event, eventIndex): ScriptEvent[] => {
      const key = identityKey(event.eventHandler?.objectId, event.eventHandler?.elementId);
      const functionName = (key ? byIdentity.get(key) : undefined) ??
        bySource.get(event.script?.trim() ?? "") ?? "";
      return [{ event: compiledEventName(event, functionName, `Event ${eventIndex + 1}`),
        ...target(path, itemId, itemPath, functionName, module, diagnostics, event.script ?? undefined) }];
    });
  });
  const dynamizations = dynamizationSources.map(({ itemId, itemPath, property, binding, handlerKey, source }) => {
    const functionName = (handlerKey ? byIdentity.get(handlerKey) : undefined) ?? bySource.get(source ?? "") ?? "";
    return { property, propertyPath: [property], trigger: triggerOf(binding),
      ...target(path, itemId, itemPath, functionName, module, diagnostics, source) };
  });
  const interfaceEvents = readInterfaceEvents(faceplate.definition.interfaceEvents);
  return { rootItemId: path, events, dynamizations, ...(module ? { module } : {}),
    ...(interfaceEvents.length && { interfaceEvents }) };
}

export function declaredModuleName(source: string, scriptPath?: string): string | undefined {
  try {
    const document = parseDocument(source, { schema: "failsafe", stringKeys: true, prettyErrors: false });
    if (document.errors.length > 0 || document.warnings.length > 0) return undefined;
    const root: unknown = document.toJS({ maxAliasCount: 0 });
    const modules = Object.entries(record(record(root)?.ScriptModules) ?? {});
    if (modules.length !== 1) return undefined;
    const [name, raw] = modules[0]!;
    const details = record(raw);
    if (!details || (details.ObjectType !== undefined && details.ObjectType !== "HmiScriptModule")) return undefined;
    if (scriptPath && details.ScriptFile !== undefined && details.ScriptFile !== scriptPath.split("/").at(-1)) return undefined;
    return name || undefined;
  } catch {
    return undefined;
  }
}

export async function readScriptCatalog(manifest: Bundle, screens: readonly ScreenView[],
  faceplates: ReadonlyMap<string, BundleFaceplate>, entries: ReadonlyMap<string, BundleEntry>): Promise<ScriptCatalog> {
  const diagnostics: ScriptDiagnostic[] = [];
  const byScreen = new Map<string, ScreenScripts>();
  const byFaceplate = new Map<string, FaceplateScripts>();
  const modules = new Map<string, ScriptModule>();
  const attempted = new Set<string>();
  const screenFiles = filenameIndex(manifest.contents.sources ?? []);
  const resources = new Set(manifest.contents.resources ?? []);
  const globalFiles = filenameIndex([...resources, ...(manifest.contents.sources ?? [])
    .filter(path => /\/scripts\//iu.test(path) && /\.hmi\.(?:yml|js)$/iu.test(path))]);
  const encoder = new TextEncoder();
  let remaining = maxSourceSize;

  async function read(path: string): Promise<string | undefined> {
    const limit = Math.min(maxFileSize, remaining);
    try {
      const entry = entries.get(path);
      if (!entry) throw new Error("missing");
      if (limit === 0 || (await entry.byteLength?.() ?? 0) > limit) throw new Error("size");
      const source = await entry.read();
      if (source.length > limit) throw new Error("size");
      const bytes = encoder.encode(source).byteLength;
      if (bytes > limit) throw new Error("size");
      remaining -= bytes;
      return source;
    } catch (error) {
      const tooLarge = error instanceof Error && error.message === "size";
      diagnostics.push({ code: "unreadable-script-source", path, message: tooLarge ?
        "Script source exceeds the file or bundle size limit." : "Could not read script source from the bundle." });
      return undefined;
    }
  }

  async function load(path: string, kind: ScriptModule["kind"]): Promise<ScriptModule | undefined> {
    if (attempted.has(path)) return modules.get(path);
    attempted.add(path);
    const source = await read(path);
    if (source === undefined) return undefined;
    const module = parseModule(path, path, kind, source, diagnostics);
    modules.set(path, module);
    return module;
  }

  async function companion(path: string, kind: "event" | "trigger"): Promise<ScriptModule | undefined> {
    const key = path.toLowerCase();
    const actual = screenFiles.get(key);
    if (actual) return load(actual, kind);
    if (screenFiles.has(key)) diagnostics.push({ code: "ambiguous-script-module", path,
      message: "Several entries match this screen script companion." });
    return undefined;
  }

  const referenced = new Set<string>();
  for (const screen of screens) {
    const stem = screen.sourcePath.toLowerCase().endsWith(screenSuffix) ?
      `source/${screen.sourcePath.slice(0, -".hmi.yml".length)}` : undefined;
    const events = stem && await companion(`${stem}.${eventCompanion}${javascriptSuffix}`, "event");
    const triggers = stem && await companion(`${stem}.${triggerCompanion}${javascriptSuffix}`, "trigger");
    const scripts = screenScripts(screen, events || undefined, triggers || undefined, diagnostics);
    byScreen.set(screen.sourcePath, scripts);
    for (const handler of [...scripts.events, ...scripts.dynamizations]) {
      if (handler.moduleId && handler.source !== undefined) referenced.add(handler.moduleId);
    }
  }
  for (const [lower, path] of screenFiles) {
    if (!path || attempted.has(path)) continue;
    const kind = lower.endsWith(`.${eventCompanion.toLowerCase()}${javascriptSuffix}`) ? "event" :
      lower.endsWith(`.${triggerCompanion.toLowerCase()}${javascriptSuffix}`) ? "trigger" : undefined;
    if (kind) await load(path, kind);
  }
  const declarations: GlobalDeclaration[] = [];
  const globalPaths = new Set([...globalFiles.keys()].filter(path => path.endsWith(javascriptSuffix)));
  // Reserve aliases from retained, declared sources too. Neither a source-only entry nor a
  // declaration without its JS file may turn into executable code or silently lose a collision.
  for (const path of globalFiles.keys()) {
    if (path.includes("/scripts/") && path.endsWith(".hmi.yml")) globalPaths.add(path.slice(0, -3) + "js");
  }
  for (const lower of globalPaths) {
    const path = globalFiles.get(lower);
    if (!path && globalFiles.has(lower)) {
      diagnostics.push({ code: "ambiguous-script-module", path: lower, message: "Several entries match this global script." });
      declarations.push({ path: lower, name: undefined, module: undefined });
      continue;
    }
    const module = path && resources.has(path) ? await load(path, "global") : undefined;
    const metadataKey = lower.slice(0, -javascriptSuffix.length) + ".hmi.yml";
    let name = path?.split("/").at(-1)?.slice(0, -javascriptSuffix.length);
    if (globalFiles.has(metadataKey)) {
      const metadata = globalFiles.get(metadataKey);
      const description = metadata ? await read(metadata) : undefined;
      name = description === undefined ? undefined : declaredModuleName(description, path);
      if (!name && (!metadata || description !== undefined)) {
        diagnostics.push({ code: "ambiguous-script-module", path: metadata ?? metadataKey,
          message: "Could not verify the declared global script name and source file." });
      }
    }
    declarations.push({ path: path ?? lower, name, module });
  }
  const index = indexAppliedGlobals(declarations, diagnostics);

  for (const [path, faceplate] of faceplates) {
    const scripts = faceplateScripts(path, faceplate, diagnostics);
    byFaceplate.set(path, scripts);
    if (scripts.module) {
      modules.set(scripts.module.id, scripts.module);
      if ([...scripts.events, ...scripts.dynamizations ?? []].some(({ source }) => source !== undefined)) {
        referenced.add(scripts.module.id);
      }
    }
  }
  const applied = { modules, ...index };
  for (const module of modules.values()) {
    for (const name of module.imports) {
      const imported = resolveAppliedImport(applied, module, name);
      if (imported) referenced.add(imported.id);
    }
  }
  for (const module of modules.values()) {
    if (module.functions.size > 0 && !referenced.has(module.id)) {
      diagnostics.push({ code: "orphan-script-module", path: module.path, message: "No script references this module." });
    }
  }
  const literalTags = scriptTagDependencyLookup(applied);
  for (const scripts of [...byScreen.values(), ...byFaceplate.values()]) {
    for (const definition of scripts.dynamizations ?? []) {
      if (definition.trigger.kind === "automatic" && definition.moduleId) {
        const staticTags = literalTags(definition.moduleId, definition.functionName);
        if (staticTags.length) definition.trigger = { kind: "automatic", staticTags };
      }
    }
  }
  const retainedPaths = new Set([...entries.keys(), ...(manifest.contents.sources ?? []), ...(manifest.contents.resources ?? [])]);
  const catalog = { screens: byScreen, faceplates: byFaceplate, ...applied, diagnostics, retainedPaths };
  const roleNames = new Set<string>();
  for (const { api } of modules.values()) {
    for (const report of api) {
      for (const role of report.roleNames ?? []) roleNames.add(role);
    }
  }
  return { ...catalog, apiInventory: buildScriptApiInventory(catalog), roleNames: [...roleNames].sort() };
}
