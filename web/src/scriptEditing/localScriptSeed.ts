import { parse } from "acorn";
import type { OpenedBundle } from "../bundle";
import { projectObjects, type EditorObject } from "../components/ProjectObjectTools";
import { getItemDescription } from "../editor/catalogue";
import { faceplateEvents } from "../editor/faceplateEvents";
import { supportsPropertyScript, targetsProperty } from "../editor/itemPropertyScripts";
import { itemEventParameters, readEventExport, type ReadyEventAction } from "../editor/objectEvents";
import { propertyParameters } from "../editor/scriptAssembly";
import { visibleScriptBody } from "../editor/scriptSource";
import { isTypedPropertyDynamic } from "../editor/typedProperties";
import type { ScreenNode, ScreenView } from "../generated/types";
import { record, stringValue } from "../render/normalize/values";
import type { ScreenScripts } from "../scripts/scriptCatalog";
import type { LocalTarget, ScriptSeed } from "./drafts";
import { companionPath } from "./retainedSource";

export interface LocalScript {
  seed: ScriptSeed;
  target: LocalTarget;
  name: string | undefined;
  action: ReadyEventAction | undefined;
  parameters: string | undefined;
  capturedParameters: string | undefined;
  restriction: string | undefined;
}

export function scriptBindings(type: string, bundle?: OpenedBundle, token?: string | null, resolution?: ScreenNode["faceplate"]):
  { events: readonly string[]; properties: readonly string[] } {
  const description = getItemDescription(type);
  const events = (description?.events ?? []).map(({ name }) => name);
  if (type === "HmiFaceplateContainer" && bundle && token) {
    for (const { name } of faceplateEvents(bundle, token, resolution)) {
      if (!events.includes(name)) events.push(name);
    }
  }
  const properties = (description?.properties ?? []).flatMap(({ vciPath }) =>
    vciPath.length === 1 && supportsPropertyScript(type, vciPath[0]!) ? [vciPath[0]!] : []);
  return { events, properties };
}

interface CapturedBody {
  body: string;
  parameters?: string;
}

function functionBody(source: string | undefined): CapturedBody | undefined {
  if (!source) return undefined;
  try {
    const ast = parse(source, { ecmaVersion: "latest", sourceType: "module" });
    const statement = ast.body.length === 1 ? ast.body[0] : undefined;
    const declaration = statement?.type === "ExportNamedDeclaration" ? statement.declaration : statement;
    if (declaration?.type !== "FunctionDeclaration") return undefined;
    const body = source.slice(declaration.body.start + 1, declaration.body.end - 1);
    const parameters = declaration.params.map((parameter) => source.slice(parameter.start, parameter.end)).join(", ");
    return { body: visibleScriptBody(body), parameters };
  } catch {
    return undefined;
  }
}

function scriptHandlers(object: EditorObject, event: string) {
  const handlers = record(object.node.properties.EventHandlers);
  return Object.entries(handlers ?? {}).flatMap(([name, value]) => {
    const handler = record(value);
    return handler && (stringValue(handler.EventName) ?? name).replace(/^\./u, "") === event ? [handler] : [];
  });
}

/** Match only an existing script binding. Ready-action conversion explicitly creates a new handler. */
export function currentScriptReference(bundle: OpenedBundle, target: LocalTarget) {
  const screen = bundle.screens.find(candidate => candidate.sourcePath === target.sourcePath);
  const object = screen && projectObjects(screen).find(candidate =>
    candidate.target.layer === target.layer && candidate.target.item === target.item);
  if (!object) return;
  if (target.kind === "event") {
    const handlers = scriptHandlers(object, target.binding);
    const handler = handlers.length === 1 ? handlers[0] : undefined;
    return handler?.ESOrigin === undefined ? stringValue(handler?.Script) : undefined;
  }
  const dynamics = record(object.node.properties.Dynamics);
  const matches = Object.entries(dynamics ?? {}).filter(([key, value]) =>
    targetsProperty(target.binding, key, record(value)?.Property));
  return matches.length === 1 ? stringValue(record(matches[0]![1])?.Script) : undefined;
}

function capturedEvent(bundle: OpenedBundle, object: EditorObject, event: string, programs: ScreenScripts | undefined,
  handler: ReturnType<typeof scriptHandlers>[number] | undefined) {
  const target = programs?.events.find((entry) => entry.event === event && entry.itemId === object.node.id);
  if (!target) return undefined;
  const module = target.moduleId ? bundle.scriptCatalog.modules.get(target.moduleId) : programs?.eventModule;
  const reference = stringValue(handler?.Script);
  const ready = module && reference && handler?.ESOrigin === "FunctionList"
    ? readEventExport(module.source, reference, handler.ESOrigin) : undefined;
  const captured = functionBody(target.source);
  return {
    name: target.functionName,
    declaration: target.source,
    moduleId: target.moduleId,
    body: ready?.body ?? captured?.body,
    parameters: captured?.parameters,
    action: ready?.action,
  };
}

function scriptLabel(screen: ScreenView, target: LocalTarget) {
  const path = screen.sourcePath.replaceAll("\\", "/").replace(/^source\//iu, "");
  const device = path.split(/(?:^|\/)screens\//iu)[0];
  return [device || "Default device", screen.name, target.layer, target.item, target.binding].join(" / ");
}

/** Version only this binding. An edit to a sibling export in the same file must not invalidate the draft. */
export function localScript(bundle: OpenedBundle, screen: ScreenView, object: EditorObject,
  kind: LocalTarget["kind"], binding: string): LocalScript {
  const programs = bundle.scriptCatalog.screens.get(screen.sourcePath);
  const target: LocalTarget = { ...object.target, sourcePath: screen.sourcePath, kind, binding };
  const label = scriptLabel(screen, target);
  const { node } = object;
  const module = kind === "event" ? programs?.eventModule : programs?.triggerModule;
  const moduleName = kind === "event" ? "VirtualEventModule" : "VirtualTriggerModule";
  const omitted = !module && (companionPath(bundle, target) !== undefined ||
    record(screen.root.properties.ScriptModules)?.[moduleName] !== undefined);
  const unavailable = "The retained script module is unreadable, ambiguous or omitted from the catalog. Its source is protected.";
  if (kind === "event") {
    const handlers = scriptHandlers(object, binding);
    const existing = handlers.length > 1 ? undefined : capturedEvent(bundle, object, binding, programs, handlers[0]);
    const custom = node.objectType === "HmiFaceplateContainer" && node.faceplateType
      ? faceplateEvents(bundle, node.faceplateType, node.faceplate).find(entry => entry.name === binding) : undefined;
    const fieldMode = node.properties.IOFieldType;
    const inputEnabled = Boolean(custom) || binding !== "InputFinished" || fieldMode === undefined || fieldMode === "InputOutput";
    const parameters = inputEnabled ? custom?.parameters ?? itemEventParameters(binding) : undefined;
    const restriction = handlers.length > 1 ? "Multiple handlers are attached to this event. Their sources are protected."
      : !inputEnabled ? "InputFinished requires an input-enabled IO field."
      : !parameters ? "Editing this event requires a verified WinCC handler signature."
      : omitted ? unavailable
      : (existing || handlers.length) && existing?.body === undefined ? "The current handler source is unavailable."
      : existing && existing.parameters !== parameters ? "The existing handler has a different signature. Its source is protected."
      : undefined;
    const version = JSON.stringify([node.objectType, handlers, existing?.moduleId, existing?.name,
      existing?.declaration, existing?.action, parameters, omitted, custom?.contentHash]);
    return {
      seed: { target, label, version, source: existing?.body ?? "", readOnly: Boolean(restriction),
        ...(custom && { eventParameters: custom.parameters, interfaceParams: custom.params }),
        fallbackSource: programs?.eventModule?.source ?? "" },
      target, name: existing?.name, action: existing?.action, parameters,
      capturedParameters: existing?.parameters, restriction,
    };
  }
  const existing = programs?.dynamizations.find((entry) =>
    entry.itemId === node.id && entry.propertyPath.length === 1 && entry.property === binding);
  const captured = functionBody(existing?.source);
  const incompatible = existing ? existing.trigger.kind !== "automatic" : isTypedPropertyDynamic(node.properties, [binding]);
  const restriction = omitted ? unavailable : incompatible ? "This property already has a different type of dynamic binding."
    : existing && !captured ? "The current property script source is unavailable." : undefined;
  const version = JSON.stringify([node.objectType, existing?.moduleId, existing?.functionName, existing?.source,
    existing?.trigger, incompatible, omitted]);
  return {
    seed: { target, label, version, source: captured?.body ?? "", readOnly: Boolean(restriction),
      fallbackSource: programs?.triggerModule?.source ?? "" },
    target, name: existing?.functionName, action: undefined, parameters: propertyParameters,
    capturedParameters: captured?.parameters, restriction,
  };
}

export function resolveLocalScript(bundle: OpenedBundle, target: LocalTarget) {
  const screen = bundle.screens.find((candidate) => candidate.sourcePath === target.sourcePath);
  if (!screen) return undefined;
  const objects = projectObjects(screen).filter(({ target: item }) => item.layer === target.layer && item.item === target.item);
  if (objects.length !== 1) return undefined;
  const object = objects[0]!;
  const { events, properties } = scriptBindings(object.node.objectType, bundle, object.node.faceplateType, object.node.faceplate);
  if (!(target.kind === "event" ? events : properties).includes(target.binding)) return undefined;
  return { screen, script: localScript(bundle, screen, object, target.kind, target.binding) };
}

export function localScriptSeed(bundle: OpenedBundle, target: LocalTarget): ScriptSeed | undefined {
  return resolveLocalScript(bundle, target)?.script.seed;
}
