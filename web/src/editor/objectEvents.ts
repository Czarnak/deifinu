import { parse, type Program } from "acorn";
import { isMap, isScalar, type YAMLMap } from "yaml";
import { scopes } from "../scripts/scriptIsolation";
import { getItemDescription } from "./catalogue";
import { eventActionBody } from "./eventActions";
import type { InterfaceEventResolver } from "./faceplateEvents";
import type { EventAction, EventScriptImport } from "./objectEditOperations";
import {
  assembleHandler, AssemblyError, itemEventParameters, namespaceImports, readIsolatedHandler, usedIdentifiers, validateHandler,
} from "./scriptAssembly";
import { matchingScriptExport } from "./scriptSource";
import { entry, mapAt, reject, scalarAt, StructuralYaml } from "./structuralYaml";

export { eventActionBody, readEventExport, type ReadyEventAction } from "./eventActions";

export { itemEventParameters } from "./scriptAssembly";

function eventExports(program: Program) {
  const exports = new Map<string, string>();
  for (const statement of program.body) {
    if (statement.type !== "ExportNamedDeclaration" || statement.declaration?.type !== "FunctionDeclaration") continue;
    const fn = statement.declaration;
    if (!fn.id || fn.generator || !fn.params.every(parameter => parameter.type === "Identifier")) continue;
    exports.set(fn.id.name, fn.params.map(parameter => parameter.name).join(", "));
  }
  return exports;
}

function readExports(source: string) {
  try {
    return eventExports(parse(source, { ecmaVersion: "latest", sourceType: "module" }));
  } catch (error) {
    if (!(error instanceof SyntaxError) && !(error instanceof RangeError)) throw error;
    return undefined;
  }
}

/** Only explicit exports with the exact editor signature can be linked and then safely re-edited. */
export function compatibleEventExports(source: string, parameters: string): string[] {
  return [...(readExports(source) ?? [])].flatMap(([name, signature]) => signature === parameters ? [name] : []);
}

function requireCurrentSignature(handler: YAMLMap, functions: ReadonlyMap<string, string>, parameters: string, event: string) {
  const reference = handler.get("Script");
  const module = "VirtualEventModule.";
  if (typeof reference !== "string" || !reference.startsWith(module) || functions.get(reference.slice(module.length)) !== parameters) {
    reject("incompatible_event_signature",
      `The existing ${event} handler must match (${parameters}). Its source is protected.`, "Script");
  }
}

export function proposeEventScriptImport(
  module: string, moduleSource: string, body: string, pending: readonly EventScriptImport[], binding: string,
  eventParameters?: string,
): EventScriptImport | undefined {
  if (pending.some((entry) => entry.module === module)) return undefined;
  try {
    const assembled = assembleHandler({ kind: "event", binding, retained: moduleSource, body, imports: pending, yaml: "",
      ...(eventParameters && { eventParameters }) });
    const draft = readIsolatedHandler(assembled);
    // The picker has no insertion position. Require the alias to resolve throughout the handler.
    const locals = new Set<string>();
    for (const names of scopes(draft).namesByScope.values()) {
      for (const name of names) locals.add(name);
    }
    const retained = namespaceImports(assembled.program).find((candidate) =>
      candidate.module === module && !locals.has(candidate.alias));
    if (retained) return retained;
    const used = usedIdentifiers(draft);
    const base = `module_${module.replace(/[^\p{ID_Continue}$]/gu, "_")}`;
    let alias = base;
    for (let index = 2; assembled.moduleIdentifiers.has(alias) || locals.has(alias) || used.has(alias); index++) {
      alias = `${base}_${index}`;
    }
    return { module, alias };
  } catch (error) {
    if (error instanceof AssemblyError || error instanceof RangeError) return undefined;
    throw error;
  }
}

export function writeItemEvent(
  yaml: StructuralYaml, screen: YAMLMap, screenName: string, item: YAMLMap, itemName: string,
  eventModule: string | undefined, event: string, action: EventAction | null,
  interfaceEvents?: InterfaceEventResolver,
): { source: string; eventModule?: string } {
  const handlers = mapAt(item, "EventHandlers");
  const existing = (handlers?.items ?? []).filter(({ key, value }) => {
    if (!isMap(value)) return false;
    const name = value.get("EventName") ?? (isScalar(key) ? key.value : undefined);
    return typeof name === "string" && name.replace(/^\./u, "") === event;
  });
  if (existing.length > 1) return reject("ambiguous_event", `More than one handler is attached to ${event}.`, event);
  const current = existing[0];
  const handler = isMap(current?.value) ? current.value : undefined;
  if (current && (handler?.get("ObjectType") !== "HmiScriptEventHandler" || handler.get("Type") !== "Script" ||
      (handler.has("ESOrigin") && handler.get("ESOrigin") !== "FunctionList"))) {
    return reject("unsupported_event_handler", `The existing ${event} handler has an unsupported form.`, event);
  }
  if (handler?.items.some(({ key }) => !isScalar(key) ||
      !["ObjectType", "EventName", "Type", "Script", "ESOrigin"].includes(String(key.value)))) {
    return reject("unsupported_event_handler", `The ${event} handler contains metadata that cannot be changed safely.`, event);
  }
  const type = String(item.get("ObjectType"));
  const declared = getItemDescription(type)?.events?.some(({ name }) => name === event);
  const token = item.get("ContainedType");
  const custom = !declared && type === "HmiFaceplateContainer" && typeof token === "string"
    ? interfaceEvents?.(token, event) : undefined;
  if (!declared && !custom) {
    return reject("unsupported_event", `${event} is not supported on ${itemName}.`, event);
  }
  if (!custom && event === "InputFinished" && item.has("IOFieldType") && item.get("IOFieldType") !== "InputOutput") {
    return reject("unsupported_event_mode", "InputFinished requires an input-enabled IO field.", "IOFieldType");
  }
  const modules = mapAt(screen, "ScriptModules");
  const declaration = modules && mapAt(modules, "VirtualEventModule");
  const filename = `${screenName}.screen.VirtualEventModule.hmi.js`;
  if (declaration && (declaration.get("ObjectType") !== "HmiScriptModule" || declaration.get("ScriptFile") !== filename)) {
    return reject("unsupported_event_module", "The screen's event module uses a different filename or format.", "Script");
  }
  if (Boolean(declaration) !== (eventModule !== undefined)) {
    return reject("missing_event_module", "Keep the declared screen event module with the source file.", "Script");
  }
  let script = eventModule ?? "";
  const parameters = custom ?? itemEventParameters(event);
  if (!parameters) {
    return reject("unsupported_event_signature", `Authoring a script for ${event} requires a verified signature.`, event);
  }
  const functionList = action?.kind === "changeScreen" || action?.kind === "setTag";
  let functionName: string;
  if (action === null || action.kind === "existing") {
    const exports = readExports(script);
    if (!exports) return reject("invalid_event_script", "The event module contains invalid JavaScript.", "Script");
    if (handler) requireCurrentSignature(handler, exports, parameters, event);
    if (action === null) {
      const target = handlers?.items.length === 1 ? entry(item, "EventHandlers") : current;
      const source = current && target ? yaml.patch([{ ...yaml.pairSpan(target), text: "" }]) : yaml.source;
      return { source, ...(eventModule === undefined ? {} : { eventModule }) };
    }
    functionName = action.functionName;
    if (!exports.has(functionName)) {
      return reject("event_function_not_found", `The event module does not export the function ${functionName}.`, "Script");
    }
    if (exports.get(functionName) !== parameters) {
      return reject("incompatible_event_signature", `${event} requires a function with parameters (${parameters}).`, "Script");
    }
  } else {
    const body = action.kind === "script" ? action.script : eventActionBody(action);
    try {
      const next = assembleHandler({ kind: "event", binding: event, retained: eventModule, yaml: yaml.source, body,
        ...(custom && { eventParameters: custom }),
        functionList, ...(action.kind === "script" && action.imports && { imports: action.imports }) });
      if (handler) requireCurrentSignature(handler, eventExports(next.program), parameters, event);
      if (action.kind === "script" && next.base === eventModule && handler && !handler.has("ESOrigin") &&
          matchingScriptExport(next.base, next.program, handler.get("Script"), body, parameters, "event")) {
        return { source: yaml.source, eventModule: next.base };
      }
      validateHandler(next);
      functionName = next.handler;
      script = next.source;
    } catch (error) {
      if (error instanceof AssemblyError && error.target === "imports") {
        return reject("event_import_alias_conflict", error.message, "Script");
      }
      if (!(error instanceof AssemblyError) && !(error instanceof RangeError)) throw error;
      return reject("invalid_event_script", `The event module would contain invalid JavaScript. ${error.message}`, "Script");
    }
  }
  const handlerBody = {
    ObjectType: "HmiScriptEventHandler", EventName: event, Type: "Script", Script: `VirtualEventModule.${functionName}`,
    ...(functionList || (action.kind === "existing" && handler &&
      scalarAt(handler, "Script")?.value === `VirtualEventModule.${functionName}` &&
      handler.get("ESOrigin") === "FunctionList") ? { ESOrigin: "FunctionList" } : {}),
  };
  const patches = [];
  if (current && handler) {
    const origin = entry(handler, "ESOrigin");
    const scriptField = scalarAt(handler, "Script")!;
    const span = yaml.pairSpan(Boolean(origin) === Boolean(handlerBody.ESOrigin) ? current : entry(handler, "Script")!);
    patches.push({ ...span, text: yaml.replaceScalars(span, [[scriptField, handlerBody.Script]]) });
    if (origin && !handlerBody.ESOrigin) {
      patches.push({ ...yaml.pairSpan(origin), text: "" });
    } else if (!origin && handlerBody.ESOrigin) {
      patches.push(yaml.append(handler, yaml.generate({ ESOrigin: handlerBody.ESOrigin }, yaml.indent(handler))));
    }
  } else {
    let number = 0;
    while (handlers?.has(`EventHandler_${number}`)) number++;
    patches.push(yaml.appendTo(item, "EventHandlers", yaml.generate({
      [`EventHandler_${number}`]: handlerBody,
    }, yaml.childIndent(item, "EventHandlers"))));
  }
  if (!declaration) {
    patches.push(yaml.appendTo(screen, "ScriptModules", yaml.generate({
      VirtualEventModule: { ObjectType: "HmiScriptModule", ScriptFile: filename },
    }, yaml.childIndent(screen, "ScriptModules"))));
  }
  // Both insertions can share EOF when the target item is the final YAML entry.
  if (patches.length === 2 && patches[0]!.start === patches[1]!.start) {
    const [handler, companion] = patches;
    return { source: yaml.patch([{ ...handler!, text: handler!.text + companion!.text }]), eventModule: script };
  }
  return { source: yaml.patch(patches), eventModule: script };
}
