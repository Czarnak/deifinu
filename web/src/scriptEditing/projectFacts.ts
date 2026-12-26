import { useEffect, useState } from "react";
import type { OpenedBundle } from "../bundle";
import type { BundleTag } from "../bundle/types";
import type { ScreenNode, ScreenView } from "../generated/types";
import type { BindingContext, ModuleFact, ProjectFacts, Resource } from "../language/contracts";
import { integerWidth, isRealType, isTextType, numberValue, scalarType } from "../render/bindings/scalarValues";
import { tagMemberKey, tagMemberPath } from "../render/bindings/tagValues";
import { scriptDetails } from "../editor/globalScriptEdits";
import { MAX_VCI_SOURCE_BYTES, vciSourceBytes } from "../editor/sourceBytes";
import { scriptDevice as scope } from "../scripts/appliedScriptModules";
import { declaredModuleName } from "../scripts/scriptCatalog";
import type { ScriptDraft } from "./scriptDrafts";

export function deviceFor(_bundle: OpenedBundle, draft: ScriptDraft): string {
  const { target } = draft;
  if (target.kind === "new" || target.kind === "global") {
    const path = target.kind === "new" ? draft.directory.trim() : target.path;
    return path.startsWith("source/") ? scope(path, "scripts") ?? "" : "";
  }
  return scope(target.sourcePath, "screens") ?? "";
}

function tagType(tag: BundleTag): string {
  if (/array$/iu.test(tag.dataType)) return "array";
  if (tag.members.length || /struct/iu.test(tag.dataType)) return "object";
  if (scalarType(tag.dataType) === "bool") return "boolean";
  if (integerWidth(tag.dataType) !== undefined || isRealType(tag.dataType)) return "number";
  if (isTextType(tag.dataType)) return "string";
  return "unknown";
}

function numeric(raw: string | undefined, whole = false): number | undefined {
  const value = numberValue(raw);
  if (value === undefined || !Number.isFinite(value)) return undefined;
  if (whole || Number.isInteger(value)) return Number.isSafeInteger(value) ? value : undefined;
  return value;
}

function addBounds(resource: Resource, tag: BundleTag) {
  const metadata = tag.metadata;
  if (resource.jsType === "array") {
    const length = numeric(metadata?.Length, true);
    const lower = numeric(metadata?.LowerBound, true);
    const upper = numeric(metadata?.UpperBound, true);
    if (length !== undefined && length > 0) resource.length = length;
    // Length alone does not establish a lower bound. Partial captures may omit members.
    if (lower !== undefined && upper !== undefined && lower > upper) return;
    if (lower !== undefined) resource.lower = lower;
    if (upper !== undefined) resource.upper = upper;
    else if (lower !== undefined && resource.length && Number.isSafeInteger(lower + resource.length - 1)) {
      resource.upper = lower + resource.length - 1;
    }
    return;
  }
  if (resource.jsType !== "number") return;
  const width = integerWidth(tag.dataType);
  if (width !== undefined) {
    resource.precision = Math.abs(width);
    if (Math.abs(width) <= 32) {
      const span = 2 ** (width < 0 ? -width : width - 1);
      resource.min = width < 0 ? 0 : -span;
      resource.max = span - 1;
    }
  }
  const min = numeric(metadata?.MinValue);
  const max = numeric(metadata?.MaxValue);
  if (min !== undefined && max !== undefined && min > max) return;
  if (min !== undefined && min > (resource.min ?? -Infinity) && min <= (resource.max ?? Infinity)) resource.min = min;
  if (max !== undefined && max < (resource.max ?? Infinity) && max >= (resource.min ?? -Infinity)) resource.max = max;
  const precision = numeric(metadata?.Precision, true);
  if (precision !== undefined && precision > 0) resource.precision = precision;
}

function tagResources(bundle: OpenedBundle, device: string, partial: Set<string>) {
  const tags: Resource[] = [];
  const types = new Map<string, readonly BundleTag[] | undefined>();
  for (const type of bundle.tagTypes ?? []) {
    if ((scope(type.path, "hmi tags") || scope(type.path, "types")) !== device) continue;
    const key = type.name.toLowerCase();
    types.set(key, types.has(key) ? undefined : type.members);
  }
  // Keep the captured entries even when recursive or repeated type references exhaust expansion.
  const expanding = new Set<string>();
  let expansionBudget = 100_000;
  function collect(tag: BundleTag, owner: string, path: string, name: string, parentConnection?: string): Resource {
    const connection = tag.metadata?.Connection ?? parentConnection;
    const description = tag.metadata?.Description ?? tag.metadata?.Comment ?? tag.metadata?.StructureType;
    const resource: Resource = { name: path, owner, type: tag.dataType, jsType: tagType(tag),
      ...(connection && { connection }), ...(description && { description }) };
    addBounds(resource, tag);
    tags.push(resource);
    const structure = tag.metadata?.StructureType?.toLowerCase();
    const expand = (members: readonly BundleTag[]) => {
      if (expanding.size) {
        if (members.length > expansionBudget) {
          partial.add("tags");
          return [];
        }
        expansionBudget -= members.length;
      }
      return members.map(member => collect(member, owner, tagMemberPath(path, tag.dataType, member.name),
        tagMemberKey(tag.dataType, member.name), connection));
    };
    if (tag.members.length) resource.members = expand(tag.members);
    else if (structure && resource.jsType !== "array") {
      const members = types.get(structure);
      if (!members || expanding.has(structure) || expanding.size >= 32) {
        partial.add("tags");
      } else {
        expanding.add(structure);
        resource.jsType = "object";
        resource.members = expand(members);
        expanding.delete(structure);
      }
    }
    // Literal Tags("Tank.Level") needs the qualified path. Typed structure members use local keys.
    return name === path ? resource : { ...resource, name };
  }
  for (const table of bundle.tagTables) {
    if (scope(table.path, "hmi tags") !== device) continue;
    for (const tag of table.tags) collect(tag, table.name, tag.name, tag.name);
  }
  return tags;
}

function indexScreen(screen: ScreenView) {
  const members: Resource[] = [];
  const items = new Map<string, ScreenNode | undefined>();
  const visit = (node: ScreenNode, layer: string) => {
    const key = JSON.stringify([layer, node.name]);
    items.set(key, items.has(key) ? undefined : node);
    members.push({ name: node.name, owner: layer, type: node.objectType });
    for (const child of node.children) visit(child, layer);
  };
  for (const layer of screen.root.children) for (const node of layer.children) visit(node, layer.name);
  return { items, screen: { name: screen.name, owner: screen.sourcePath, members } };
}

const screens = new WeakMap<ScreenView, ReturnType<typeof indexScreen>>();
function screenFacts(screen: ScreenView) {
  const existing = screens.get(screen);
  if (existing) return existing;
  const indexed = indexScreen(screen);
  screens.set(screen, indexed);
  return indexed;
}

export function contextFor(bundle: OpenedBundle, { target, readOnly }: ScriptDraft): BindingContext {
  if (target.kind === "new" || target.kind === "global") return {};
  const screen = bundle.screens.find(s => s.sourcePath === target.sourcePath);
  if (!screen) return {};
  const node = screenFacts(screen).items.get(JSON.stringify([target.layer, target.item]));
  if (!node) return { screen: screen.name };
  const context: BindingContext = { screen: screen.name, item: target.item, itemType: node.objectType };
  if (target.kind === "property") {
    if (target.binding === "Visible") context.returnType = "boolean";
    if (target.binding === "BackColor") context.returnType = "number";
    if (target.binding === "Text") context.returnType = "string";
    const dynamic = bundle.scriptCatalog.screens.get(target.sourcePath)?.dynamizations.find(d =>
      d.itemId === node.id && d.propertyPath.length === 1 && d.property === target.binding);
    // Never use the previous handler's inferred staticTags as evidence of a current read.
    if (dynamic?.trigger.kind === "tag") context.triggers = dynamic.trigger.tags;
    if ((!dynamic && !readOnly) || dynamic?.trigger.kind === "automatic") context.automatic = true;
  }
  return context;
}

interface Pair { js: string[]; yaml: string[] }

async function globalModules(bundle: OpenedBundle, device: string, partial: Set<string>) {
  const pairs = new Map<string, Pair>();
  const modules: ModuleFact[] = [];
  const { sources = [], resources = [] } = bundle.manifest.contents;
  const retained = new Set([...sources, ...resources]);
  const paths = new Set([...retained, ...bundle.entries.keys(), ...bundle.reservedScriptPaths ?? []]);
  const modulePaths = [...paths].filter(path =>
    /^source\//iu.test(path) && scope(path, "scripts") === device && /\.hmi\.(?:yml|js)$/iu.test(path));
  for (const path of modulePaths) {
    if (!retained.has(path)) continue;
    const stem = path.slice(0, path.lastIndexOf(".")).toLowerCase();
    const pair: Pair = pairs.get(stem) ?? { js: [], yaml: [] };
    (/\.js$/iu.test(path) ? pair.js : pair.yaml).push(path);
    pairs.set(stem, pair);
  }
  let remaining = 64 * 1024 * 1024;
  const decoder = new TextDecoder("utf-8", { fatal: true });
  async function read(path: string): Promise<string | undefined> {
    const entry = bundle.entries.get(path);
    const limit = Math.min(remaining, MAX_VCI_SOURCE_BYTES);
    if (!entry || !limit || (await entry.byteLength?.() ?? 0) > limit) return undefined;
    const bytes = await entry.readBytes?.();
    if (bytes && bytes.length > limit) return undefined;
    const source = bytes ? decoder.decode(bytes) : await entry.read();
    const length = bytes?.length ?? vciSourceBytes(source, limit);
    if (length > limit) return undefined;
    remaining -= length;
    return source;
  }
  for (const { js, yaml } of pairs.values()) {
    const path = yaml[0] ?? js[0]!;
    const script = js[0] ?? path.slice(0, -3) + "js";
    try {
      if (yaml.length > 1 || js.length > 1) throw new Error("Ambiguous paths");
      const metadata = yaml[0] ? await read(yaml[0]) : undefined;
      const name = yaml.length
        ? metadata && declaredModuleName(metadata, js[0])
        : script.split("/").at(-1)?.slice(0, -".hmi.js".length);
      if (!name) {
        // Even when strict decoding fails, reserve names recognized by the project writer.
        const reserved = metadata && scriptDetails(path, metadata);
        if (reserved) modules.push({ name: reserved.name, path, readOnly: true });
        throw new Error("Unavailable module declaration");
      }
      const source = js[0] ? await read(js[0]).catch(() => undefined) : undefined;
      // Analysis accepts captured JS alone. Editing requires the exact package used by the writer.
      const editable = metadata !== undefined && source !== undefined ? scriptDetails(path, metadata) : undefined;
      const readOnly = !editable || editable.name !== name || editable.scriptPath !== script;
      modules.push({ name, path, ...(source !== undefined && { source }), ...(readOnly && { readOnly }) });
      if (source !== undefined) continue;
    } catch {
      // A broken or inaccessible declaration cannot poison unrelated modules or authorize a fallback name.
    }
    partial.add("modules");
    partial.add(path);
  }
  return { modules, modulePaths };
}

async function collectFacts(bundle: OpenedBundle, device: string): Promise<ProjectFacts> {
  const partial = new Set<string>();
  const coverage = bundle.inventory?.resources;
  if (!device || coverage?.scope !== "wholeDevice") {
    partial.add("tags");
    partial.add("screens");
    partial.add("modules");
  }
  const { source } = bundle.manifest;
  const sameDevice = !source.hmiDevice || device === "." || device.split("/").at(-1) === source.hmiDevice.toLowerCase();
  const base = { device, engineeringVersion: source.tiaVersion,
    ...(source.deviceType && device && sameDevice && { family: source.deviceType }) };
  if (!device) return { ...base, tags: [], screens: [], modules: [], partial: [...partial] };
  for (const { path } of bundle.sourceDiagnostics) {
    if ((scope(path, "hmi tags") || scope(path, "types")) !== device) continue;
    partial.add("tags");
    partial.add(path);
  }
  const globals = await globalModules(bundle, device, partial);
  return { ...base, ...globals, tags: tagResources(bundle, device, partial), partial: [...partial],
    screens: bundle.screens.filter(screen => scope(screen.sourcePath, "screens") === device)
      .map(screen => screenFacts(screen).screen) };
}

// A bundle is one applied revision. Typing changes the worker overlay, never this cache.
const facts = new WeakMap<OpenedBundle, Map<string, Promise<ProjectFacts>>>();
export function projectFacts(bundle: OpenedBundle, device: string): Promise<ProjectFacts> {
  const key = device.toLowerCase();
  const devices = facts.get(bundle) ?? new Map<string, Promise<ProjectFacts>>();
  const existing = devices.get(key);
  if (existing) return existing;
  const pending = collectFacts(bundle, key);
  devices.set(key, pending);
  facts.set(bundle, devices);
  return pending;
}

export function eventModuleNames(project: ProjectFacts) {
  const names = new Map<string, string | undefined>();
  for (const { name, source } of project.modules) {
    const key = name.toLowerCase();
    names.set(key, names.has(key) || source === undefined ? undefined : name);
  }
  return [...names.values()].filter(name => name !== undefined).sort();
}

export function useEventModules(bundle: OpenedBundle, sourcePath: string): readonly string[] {
  const device = scope(sourcePath, "screens") ?? "";
  const [loaded, setLoaded] = useState<{ bundle: OpenedBundle; device: string; names: string[] }>();
  useEffect(() => {
    let active = true;
    void projectFacts(bundle, device).then(project => {
      if (active) setLoaded({ bundle, device, names: eventModuleNames(project) });
    }, () => {
      if (active) setLoaded({ bundle, device, names: [] });
    });
    return () => { active = false; };
  }, [bundle, device]);
  return loaded?.bundle === bundle && loaded.device === device ? loaded.names : [];
}
