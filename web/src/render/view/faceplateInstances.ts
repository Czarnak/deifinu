import { scenarioInstanceScope, type ScenarioInstanceAddress, type ScenarioInstanceRegistration } from "../bindings/tagStore";
import type { RawProperties, RenderItem, RenderModel, RenderScreen } from "../normalize";

export const maxEmbedDepth = 8;

function record(value: unknown): RawProperties {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value as RawProperties : {};
}

export function faceplateInterface(definition: RenderScreen, container: RenderItem) {
  const interfaceValues: RawProperties = { ...definition.interfaceDefaults, ...container.faceplate?.interface };
  const aliases = new Map<string, string>();
  const dataTypes = new Map<string, string>();
  for (const raw of definition.interfaceDefinitions ?? []) {
    const { name, localTagName, dataType, typeSpecifier } = record(raw);
    if (typeof name !== "string") continue;
    const type = typeof dataType === "string" ? dataType : typeof typeSpecifier === "string" ? typeSpecifier : undefined;
    if (type !== undefined) dataTypes.set(name, type);
    if (typeof localTagName !== "string") continue;
    const tag = record(interfaceValues[name]).tag;
    if (typeof tag === "string" && tag) aliases.set(localTagName, tag);
  }
  return { interfaceValues, aliases: Object.fromEntries(aliases), dataTypes };
}

function relativePath(value: string) {
  return value.replaceAll("\\", "/").replace(/^\/+/, "");
}

export function resolveScreen(screens: readonly RenderScreen[], owner: RenderScreen, reference: string) {
  const path = relativePath(reference);
  if (!path) return undefined;
  const exact = screens.find((candidate) => relativePath(candidate.sourcePath) === path);
  if (exact) return exact;

  const name = path.split("/").at(-1)?.replace(/\.screen\.hmi\.ya?ml$/i, "");
  const byName = screens.filter((candidate) => candidate.name === name);
  if (byName.length < 2) return byName[0];
  const folder = relativePath(owner.sourcePath).split("/").slice(0, -1).join("/");
  const local = byName.filter((candidate) => relativePath(candidate.sourcePath).split("/").slice(0, -1).join("/") === folder);
  return local.length === 1 ? local[0] : undefined;
}

function uniqueItem(items: readonly RenderItem[], id: string): RenderItem | undefined {
  let match: RenderItem | undefined;
  const pending = [...items];
  while (pending.length) {
    const item = pending.pop()!;
    if (item.id === id) {
      if (match) return undefined;
      match = item;
    }
    for (const child of item.children) pending.push(child);
  }
  return match;
}

function hasDynamicScreen(item: RenderItem): boolean {
  return item.bindings.some((binding) => {
    const { property, definition } = record(binding);
    const configured = record(definition).Property;
    const field = typeof configured === "string" ? configured.replace(/^\./, "") : "";
    return (field || property) === "Screen";
  });
}

/** Validate a saved route on the bundle model without registering any tags. */
export function resolveInstanceRoute(model: RenderModel, address: ScenarioInstanceAddress,
  device: string, screenScope: (sourcePath: string) => string) {
  let current = model.screens.find(({ sourcePath }) => sourcePath === address.rootScreen);
  if (!current || screenScope(current.sourcePath) !== device || address.route.length > maxEmbedDepth) return undefined;
  const owners = new Set([current]);
  const screens = [current.sourcePath];
  const definitions: string[] = [];
  const registrations: ScenarioInstanceRegistration[] = [];
  let parentScope: string | undefined;

  for (const [index, { itemId, targetPath }] of address.route.entries()) {
    const item = uniqueItem(current.items, itemId);
    if (!item) return undefined;
    if (item.kind === "faceplate") {
      const definition = item.faceplate?.definitionPath === targetPath && model.faceplates.get(targetPath);
      if (!definition || owners.has(definition)) return undefined;
      const placement = { rootScreen: address.rootScreen, route: address.route.slice(0, index + 1) };
      registrations.push({
        address: placement,
        localTags: definition.localTags ?? [],
        upstream: parentScope ?? device,
        aliases: faceplateInterface(definition, item).aliases,
      });
      definitions.push(targetPath);
      parentScope = scenarioInstanceScope(placement);
      current = definition;
    } else if (item.kind === "window") {
      const target = model.screens.find(({ sourcePath }) => sourcePath === targetPath);
      if (!target || owners.has(target)) return undefined;
      const staticTarget = resolveScreen(model.screens, current, item.window?.screenName ?? "");
      // Another target of a live Screen binding can be dormant when the bundle first opens.
      if (target !== staticTarget && !hasDynamicScreen(item)) return undefined;
      if (screenScope(target.sourcePath) !== device) return "cross-device-window" as const;
      screens.push(targetPath);
      parentScope = undefined;
      current = target;
    } else {
      return undefined;
    }
    owners.add(current);
  }

  return parentScope ? { registrations, screens, definitions } : undefined;
}
