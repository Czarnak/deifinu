import type { BundleEntry } from "../../bundle";
import type { ScriptFaceplateProperties } from "../../scripts/scriptWorkerProtocol";
import type { AtRestResolver, FaceplateTagContext, LiveResolver, ReadInterface, ScriptResult, TagValue } from "../bindings";
import { firstFlashPhases, type FlashPhases, type FlashRate } from "../bindings/flashClock";
import { scenarioInstanceScope, tagRefKey, type ScenarioInstanceAddress, type TagRef, type TagStore } from "../bindings/tagStore";
import { styleDefaults } from "../defaults";
import {
  applyRenderProperties,
  applyScriptItemProperties,
  invalidEnumValueCode,
  bindingInput,
  type RawProperties,
  type RenderDiagnostic,
  type RenderImage,
  type RenderItem,
  type RenderModel,
  type RenderScreen,
  type ResolvedRenderProperties,
} from "../normalize";
import { booleanValue, parseOpacity } from "../normalize/values";
import { faceplateInterface, maxEmbedDepth, resolveScreen } from "./faceplateInstances";
import { supportsIoFormat } from "./formatIo";

export interface ViewIssue {
  code: string;
  selectionId: string;
  detail?: string;
  message?: string;
  property?: string;
  severity?: RenderDiagnostic["severity"];
}

export interface ViewNode {
  id: string;
  parentId: string | null;
  item: RenderItem;
  tagScope?: string;
  layerId?: string;
  ownVisible: boolean;
  visible: boolean;
  disabledByParent?: true;
  hiddenByOverride?: true;
  authorizationRequired?: true;
  previewOpacity?: number;
  children: readonly ViewNode[];
  embed?: { screen: RenderScreen; nodes: readonly ViewNode[]; faceplate?: ViewFaceplateMetadata };
  placeholder?: ViewIssue;
}

export interface ViewFaceplateMetadata {
  readonly tagScope: string;
  readonly snapshotProperties: () => ScriptFaceplateProperties;
}

export function scriptItemEnabled(item: RenderItem): boolean {
  const binding = item.bindingResults?.Enabled;
  return booleanValue(item.effective.Enabled ?? (binding?.status === "resolved" ? binding.value : item.raw.Enabled)) !== false;
}

export function scriptNodeOperable({ visible, item, authorizationRequired, disabledByParent }: ViewNode): boolean {
  return visible && !authorizationRequired && !disabledByParent && item.kind !== "group" && scriptItemEnabled(item);
}

export type ViewPreviewMode = "editor" | "at-rest";

export interface ViewPreview {
  mode: ViewPreviewMode;
  visibility: ReadonlyMap<string, boolean>;
}

interface VisibilityGate {
  visible: boolean;
  hiddenByOverride?: true;
}

interface AncestorState extends VisibilityGate {
  disabledByParent?: true;
  authorizationRequired?: true;
}

export interface ViewVisibility extends VisibilityGate {
  own: boolean;
}

export interface ViewLayer extends VisibilityGate {
  id: string;
  sourceId: string;
  parentLayerId?: string;
  name: string;
  ownerId: string | null;
  ownVisible: boolean;
}

export interface ViewScene {
  screen: RenderScreen;
  nodes: readonly ViewNode[];
  byId: ReadonlyMap<string, ViewNode>;
  layers: readonly ViewLayer[];
  visibility: ReadonlyMap<string, ViewVisibility>;
  issues: readonly ViewIssue[];
  images: ReadonlyMap<string, BundleEntry>;
  visibleImages: ReadonlySet<string>;
  dependencies?: ViewDependencies;
  flashPhases?: FlashPhases;
  scriptOverrides?: ScriptItemOverrides;
  scriptResults?: ScriptResults;
  scriptsRunning?: boolean;
  instanceNamespace?: string;
}

export type ScriptItemOverrides = ReadonlyMap<string, { readonly sourcePath: string; readonly values: RawProperties }>;
export type ScriptResults = ReadonlyMap<string, {
  readonly sourcePath: string;
  readonly values: Readonly<Record<string, ScriptResult>>;
}>;

interface ViewDependencies {
  byNode: ReadonlyMap<string, readonly TagRef[]>;
  byTag: ReadonlyMap<string, ReadonlySet<string>>;
  byFlash: ReadonlyMap<FlashRate, ReadonlySet<string>>;
}

interface LiveViewOptions {
  resolver: LiveResolver;
  previous?: ViewScene;
  lastRendered?: ViewScene;
  dirty?: ReadonlySet<string>;
  phases?: FlashPhases;
  scriptOverrides?: ScriptItemOverrides;
  scriptResults?: ScriptResults;
  scriptsRunning?: boolean;
  instanceNamespace?: string;
}

const maxEmbeddedItems = 12_000;

interface FaceplateScope {
  interfaceValues: RawProperties;
  tags?: { context: FaceplateTagContext; localTags: readonly unknown[] };
  read?: ReadInterface;
  metadata?: ViewFaceplateMetadata;
}

interface ScreenInstance {
  owners: readonly RenderScreen[];
  path: readonly string[];
  route: ScenarioInstanceAddress["route"];
  layers: ReadonlyMap<string, ViewLayer>;
  scope: FaceplateScope | undefined;
}

function record(value: unknown): RawProperties {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value as RawProperties : {};
}

const maxInterfaceValueDepth = 24;
const maxInterfaceValueWork = 256;
const maxInterfaceSnapshotWork = 4_096;

function snapshotInterfaceValue(value: unknown, budget: { remaining: number }, depth = 0,
  ancestors = new Set<object>()): TagValue | undefined {
  // Scalar properties require no nested copy and stay available after structured work is exhausted.
  if (depth !== 0 || typeof value === "object") {
    if (depth > maxInterfaceValueDepth || budget.remaining === 0) return undefined;
    budget.remaining--;
  }
  if (typeof value === "boolean" || typeof value === "string") return value;
  if (typeof value === "number") return Number.isFinite(value) ? value : undefined;
  if (value === null || typeof value !== "object" || ancestors.has(value)) return undefined;
  const prototype: unknown = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) return undefined;

  ancestors.add(value);
  try {
    const members: [string, TagValue][] = [];
    for (const name in value) {
      if (!Object.hasOwn(value, name)) continue;
      const snapshot = snapshotInterfaceValue((value as RawProperties)[name], budget, depth + 1, ancestors);
      if (snapshot === undefined) return undefined;
      members.push([name, snapshot]);
    }
    return Object.fromEntries(members);
  } finally {
    ancestors.delete(value);
  }
}

function snapshotInterface(definition: RenderScreen, read: ReadInterface): ScriptFaceplateProperties {
  const names = new Set((definition.interfaceDefinitions ?? []).flatMap((raw) => {
    const { name } = record(raw);
    return typeof name === "string" ? [name] : [];
  }));
  let remaining = maxInterfaceSnapshotWork;
  return Object.fromEntries([...names].map((name): [string, TagValue | undefined] => {
    // One oversized property cannot consume the whole snapshot budget.
    const available = Math.min(maxInterfaceValueWork, remaining);
    const budget = { remaining: available };
    const value = snapshotInterfaceValue(read(name, () => undefined)?.value, budget);
    remaining -= available - budget.remaining;
    return [name, value];
  }));
}

function retainScriptWrites(writes: RawProperties, former: RenderItem, item: RenderItem): RawProperties {
  const entries = Object.entries(writes);
  const retained = entries.filter(([property]) => {
    const binding = item.bindingResults?.[property];
    if (binding?.status !== "resolved" || binding.strategy === "script") return true;
    if (item.diagnostics.some((issue) => issue.property === property &&
      (issue.code === "invalid-property" || issue.code === invalidEnumValueCode))) return true;
    const previous = former.bindingResults?.[property];
    return previous?.status === "resolved" && Object.is(previous.value, binding.value);
  });
  return retained.length === entries.length ? writes : Object.fromEntries(retained);
}

function faceplateScope(definition: RenderScreen, container: RenderItem, owner: RenderScreen,
  live?: { resolver: LiveResolver; address: ScenarioInstanceAddress; upstreamScope?: string | undefined;
    instanceNamespace?: string | undefined }, parent?: FaceplateScope): FaceplateScope {
  const { interfaceValues, aliases: tagAliases, dataTypes } = faceplateInterface(definition, container);
  const links = container.faceplate?.interfaceLinks;
  if (live) {
    const store = live.resolver.store;
    const upstream = live.upstreamScope ?? store.screenScope(owner.sourcePath);
    const scenarioScope = scenarioInstanceScope(live.address);
    const namespaced = live.instanceNamespace !== undefined;
    const scope = namespaced ? "\0live-faceplate:" + JSON.stringify([live.instanceNamespace, scenarioScope]) : scenarioScope;
    // Scenario addresses identify root-screen routes and cannot distinguish popup instances.
    store.registerInstance(scope, definition.localTags ?? [], upstream, tagAliases,
      namespaced ? undefined : live.address, live.instanceNamespace);
    const input = bindingInput(container);
    const read: ReadInterface = (name, onRead) => {
      // Forward the dependency callback so a change on the owning screen also
      // invalidates a nested item that reads a linked interface property.
      if (links && Object.hasOwn(links, name)) return parent?.read?.(links[name]!, onRead);
      return live.resolver.readInterface(input, upstream, name,
        Object.hasOwn(interfaceValues, name) ? interfaceValues[name] : undefined, dataTypes.get(name), onRead);
    };
    return { interfaceValues, read, metadata: { tagScope: scope, snapshotProperties: () => snapshotInterface(definition, read) },
      tags: { localTags: definition.localTags ?? [], context: { sourcePath: owner.sourcePath, scope, tagAliases } } };
  }
  const scope: FaceplateScope = { interfaceValues };
  if (links) {
    const values = new Map(Object.entries(interfaceValues));
    for (const [target, source] of Object.entries(links)) {
      const value = parent && Object.hasOwn(parent.interfaceValues, source) ? parent.interfaceValues[source] : undefined;
      if (typeof value === "boolean" || typeof value === "string" || (typeof value === "number" && Number.isFinite(value))) {
        values.set(target, value);
      } else values.delete(target);
    }
    scope.interfaceValues = Object.fromEntries(values);
  }
  if (definition.localTags?.length && Object.keys(tagAliases).length) {
    const upstream = parent && { localTags: owner.localTags ?? [], ...(parent.tags && { context: parent.tags.context }) };
    scope.tags = { localTags: definition.localTags,
      context: { sourcePath: owner.sourcePath, tagAliases, ...(upstream && { upstream }) } };
  }
  return scope;
}

export function retirePopupTagScopes(store: TagStore, namespace: string): void {
  store.retireInstanceNamespace(namespace);
}

/** Register device aliases before a saved scenario can be applied on any screen. */
export function prepareBundleTagAliases(model: RenderModel, resolver: LiveResolver): void {
  for (const screen of model.screens) {
    const visit = (items: readonly RenderItem[]): void => {
      for (const item of items) {
        const path = item.faceplate?.definitionPath;
        const definition = path && model.faceplates.get(path);
        if (definition && path) faceplateScope(definition, item, screen, {
          resolver, address: { rootScreen: screen.sourcePath, route: [{ itemId: item.id, targetPath: path }] },
        });
        visit(item.children);
      }
    };
    visit(screen.items);
  }
}

function applyInterface(item: RenderItem, scope: FaceplateScope, resolveAtRest?: AtRestResolver,
  liveResult?: ResolvedRenderProperties, lastRendered?: RenderItem): RenderItem {
  const { interfaceValues, tags } = scope;
  const rest = liveResult ?? (tags && resolveAtRest?.(bindingInput(item, tags.localTags), tags.context));
  const overrides = new Map(Object.entries(rest?.overrides ?? {}));
  const diagnostics: RenderDiagnostic[] = [...rest?.diagnostics ?? []];

  for (const [property, rawLink] of Object.entries(record(item.raw.dynamics))) {
    const link = record(rawLink);
    if (link.dynamicType !== "PropertyLinkDynamic") continue;
    if (liveResult?.results && Object.hasOwn(liveResult.results, property)) continue;
    const name = record(record(link.propertyLinkDynamic).optionalName).name;
    if (link.valueConverter != null) {
      diagnostics.push({ code: "unsupported-property-link", property, message: "The property link has a converter." });
    } else if (typeof name !== "string" || !Object.hasOwn(interfaceValues, name)) {
      diagnostics.push({ code: "unresolved-property-link", property, message: "The interface property is missing." });
    } else {
      overrides.set(property, interfaceValues[name]);
    }
  }
  if (!overrides.size && !diagnostics.length && !rest?.results) return item;
  return applyRenderProperties(item, Object.fromEntries(overrides), diagnostics, rest?.results,
    lastRendered ? { lastRendered } : undefined);
}

const imageTypes: Readonly<Record<string, string>> = {
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  webp: "image/webp",
  bmp: "image/bmp",
  gif: "image/gif",
  avif: "image/avif",
  ico: "image/x-icon",
  svg: "image/svg+xml",
};

export function imageMime(path: string): string | undefined {
  const extension = path.split(".").at(-1)?.toLowerCase() ?? "";
  return Object.hasOwn(imageTypes, extension) ? imageTypes[extension] : undefined;
}

export function viewLayerId(screenId: string, layerId: string, instancePath: readonly string[] = []): string {
  return `layer:${JSON.stringify([screenId, ...instancePath, layerId])}`;
}

export function buildViewScene(
  screen: RenderScreen,
  model: RenderModel,
  entries: ReadonlyMap<string, BundleEntry>,
  resolveAtRest?: AtRestResolver,
  preview?: ViewPreview,
  live?: LiveViewOptions,
): ViewScene {
  const byId = new Map<string, ViewNode>();
  const layers: ViewLayer[] = [];
  const visibility = new Map<string, ViewVisibility>();
  const issues: ViewIssue[] = [];
  const images = new Map<string, BundleEntry>();
  const visibleImages = new Set<string>();
  const editor = preview?.mode === "editor";
  const dependencies = {
    byNode: new Map<string, readonly TagRef[]>(), byTag: new Map<string, Set<string>>(),
    byFlash: new Map<FlashRate, Set<string>>(),
  };
  const phases = live?.phases ?? firstFlashPhases;
  let prunedOverrides: Map<string, { readonly sourcePath: string; readonly values: RawProperties }> | undefined;
  let embeddedItems = 0;

  function rememberReads(id: string, reads: readonly TagRef[]): void {
    if (!reads.length) return;
    dependencies.byNode.set(id, reads);
    for (const ref of reads) {
      const key = tagRefKey(ref);
      const items = dependencies.byTag.get(key) ?? new Set<string>();
      items.add(id);
      dependencies.byTag.set(key, items);
    }
  }

  function resolveVisibility(id: string, atRest: boolean, gate: VisibilityGate, fromScript = false): ViewVisibility {
    const choice = preview?.visibility.get(id);
    const own = choice ?? (editor && !fromScript || atRest);
    const state: ViewVisibility = {
      own, visible: own && gate.visible,
      ...(choice === false || gate.hiddenByOverride ? { hiddenByOverride: true } : {}),
    };
    visibility.set(id, state);
    return state;
  }

  function materializeScreen(
    current: RenderScreen, owners: readonly RenderScreen[], path: readonly string[],
    route: ScenarioInstanceAddress["route"], parentId: string | null, parent: AncestorState, scope?: FaceplateScope,
  ) {
    const gate: AncestorState = {
      ...parent, visible: parent.visible && (editor || current.rootVisible !== false),
      ...(current.authorizationRequired && { authorizationRequired: true }),
    };
    const instanceLayers = new Map<string, ViewLayer>();
    for (const layer of current.layers ?? []) {
      const id = viewLayerId(screen.id, layer.id, path);
      // Normalized layers are ordered with each parent before its descendants.
      const parentLayer = layer.parentLayerId === undefined ? undefined : instanceLayers.get(layer.parentLayerId);
      const { own, visible, hiddenByOverride } = resolveVisibility(id, layer.visible, parentLayer ?? gate);
      const layerView: ViewLayer = {
        id, sourceId: layer.id, name: layer.name, ownerId: parentId, ownVisible: own, visible,
        ...(parentLayer ? { parentLayerId: parentLayer.id } : {}),
        ...(hiddenByOverride ? { hiddenByOverride } : {}),
      };
      instanceLayers.set(layer.id, layerView);
      layers.push(layerView);
    }
    return materialize(current.items, { owners, path, route, layers: instanceLayers, scope }, parentId, gate);
  }

  function materialize(
    items: readonly RenderItem[], instance: ScreenInstance, parentId: string | null, parent: AncestorState,
  ): readonly ViewNode[] {
    const { owners, path, route, layers: instanceLayers, scope } = instance;
    const tagScope = scope?.tags?.context.scope;
    const nodes: ViewNode[] = [];
    for (const original of items) {
      if (path.length && embeddedItems >= maxEmbeddedItems) {
        issues.push({ code: "embed-limit", selectionId: parentId ?? screen.id });
        break;
      }
      if (path.length) embeddedItems++;
      const id = path.length ? JSON.stringify([...path, original.id]) : original.id;
      const former = (live?.previous ?? live?.lastRendered)?.byId.get(id);
      const sameItem = former && former.item.sourcePath === original.sourcePath && former.item.raw === original.raw
        && former.tagScope === tagScope ? former : undefined;
      const reusable = live?.previous ? sameItem : undefined;
      let item = original;
      if (live) {
        if (reusable && !live.dirty?.has(id)) {
          item = reusable.item;
          rememberReads(id, live.previous?.dependencies?.byNode.get(id) ?? []);
        } else {
          if (original.bindings.length || original.kind === "symbolic-io") {
            const reads: TagRef[] = [];
            const script = live.scriptResults?.get(id);
            const scriptValues = script?.sourcePath === original.sourcePath ? script.values : undefined;
            const resolved = live.resolver.resolve(bindingInput(original, scope?.tags?.localTags),
              scope?.tags?.context, (ref) => reads.push(ref), scope?.read, phases,
              scriptValues && ((property) => Object.hasOwn(scriptValues, property) ? scriptValues[property] : undefined),
              live.scriptsRunning);
            rememberReads(id, reads);
            item = scope ? applyInterface(original, scope, undefined, resolved, sameItem?.item)
              : applyRenderProperties(original, resolved.overrides, resolved.diagnostics, resolved.results,
                sameItem ? { lastRendered: sameItem.item } : undefined);
          }
          const script = live.scriptOverrides?.get(id);
          if (script?.sourcePath === original.sourcePath) {
            const values = reusable ? retainScriptWrites(script.values, reusable.item, item) : script.values;
            if (values !== script.values) {
              prunedOverrides ??= new Map(live.scriptOverrides);
              if (Object.keys(values).length) prunedOverrides.set(id, { sourcePath: script.sourcePath, values });
              else prunedOverrides.delete(id);
            }
            item = applyScriptItemProperties(item, values);
          }
        }
      } else if (scope) {
        item = applyInterface(original, scope, resolveAtRest);
      }
      if (live && item.bindingResults) {
        for (const { flash } of Object.values(item.bindingResults)) {
          if (!flash) continue;
          const items = dependencies.byFlash.get(flash.rate) ?? new Set<string>();
          items.add(id);
          dependencies.byFlash.set(flash.rate, items);
        }
      }
      const layer = item.layerId === undefined ? undefined : instanceLayers.get(item.layerId);
      const gate: VisibilityGate = layer ? {
        visible: parent.visible && layer.visible,
        ...(parent.hiddenByOverride || layer.hiddenByOverride ? { hiddenByOverride: true } : {}),
      } : parent;
      const atRest = layer ? item.ownVisible ?? item.visible : item.visible;
      const state = resolveVisibility(id, atRest, gate, item.provenance.Visible === "script");
      const { own, visible, hiddenByOverride } = state;
      const definitionPath = item.faceplate?.definitionPath;
      const definition = definitionPath ? model.faceplates.get(definitionPath) : undefined;
      const protectedHere = item.authorizationRequired || definition?.authorizationRequired;
      const restricted = protectedHere || parent.authorizationRequired;
      const descendants: AncestorState = {
        ...state,
        ...(restricted && { authorizationRequired: true }),
        ...((parent.disabledByParent || !scriptItemEnabled(item)) && { disabledByParent: true }),
      };
      if (protectedHere) {
        issues.push({
          selectionId: id, code: "unverified-authorization", property: "Authorization",
          message: "The simulator cannot verify this authorization. Interaction is disabled for this object and its contents.",
        });
      }
      const previewOpacity = editor && item.style.opacity === 0 && item.provenance.Opacity === "binding"
        ? parseOpacity(item.raw.Opacity) ?? styleDefaults(item.kind).opacity
        : undefined;
      const node: ViewNode = {
        id,
        parentId,
        item,
        ...(tagScope !== undefined && { tagScope }),
        ...(layer ? { layerId: layer.id } : {}),
        ownVisible: own,
        visible,
        ...(parent.disabledByParent && { disabledByParent: true }),
        ...(hiddenByOverride ? { hiddenByOverride } : {}),
        ...(previewOpacity !== undefined ? { previewOpacity } : {}),
        ...(restricted && { authorizationRequired: true }),
        children: materialize(item.children, instance, id, descendants),
      };
      for (const diagnostic of item.diagnostics) issues.push({ selectionId: id, ...diagnostic });

      const problem = (code: string, detail?: string, placeholder = true) => {
        const existing = item.diagnostics.find((diagnostic) => diagnostic.code === code);
        const issue: ViewIssue = {
          code, selectionId: id, ...(detail !== undefined && { detail }),
          ...(code === "missing-graphic" && existing && { message: existing.message }),
        };
        if (!existing) issues.push(issue);
        if (placeholder) node.placeholder = issue;
      };
      if (item.kind === "faceplate" || item.kind === "window") {
        const owner = owners.at(-1) ?? screen;
        const windowName = item.window?.screenName ?? "";
        const embedded = item.kind === "faceplate"
          ? definition
          : resolveScreen(model.screens, owner, windowName);
        const detail = item.faceplate?.type || windowName;
        if (!embedded) problem(item.kind === "faceplate" ? "missing-faceplate" : "missing-screen", detail);
        else if (owners.includes(embedded)) problem("embed-cycle", detail);
        else if (owners.length > maxEmbedDepth || embeddedItems >= maxEmbeddedItems) problem("embed-limit", detail);
        else {
          const nestedRoute = [...route, { itemId: item.id, targetPath: definitionPath ?? embedded.sourcePath }];
          const nestedScope = item.kind === "faceplate" ? faceplateScope(embedded, item, owner, live && {
            resolver: live.resolver, address: { rootScreen: screen.sourcePath, route: nestedRoute }, upstreamScope: tagScope,
            instanceNamespace: live.instanceNamespace,
          }, scope) : undefined;
          node.embed = {
            screen: embedded,
            nodes: materializeScreen(embedded, [...owners, embedded], [...path, item.id], nestedRoute, id, descendants, nestedScope),
            ...(nestedScope?.metadata && { faceplate: nestedScope.metadata }),
          };
        }
      } else if (item.kind === "graphic" || item.image || item.alternateImage) {
        function collectImage(image: RenderImage | undefined, code: string, placeholder: boolean) {
          const imagePath = image?.path;
          const entry = imagePath ? entries.get(imagePath) : undefined;
          if (imagePath && entry?.readBytes && imageMime(imagePath)) {
            images.set(imagePath, entry);
            if (visible) visibleImages.add(imagePath);
          } else {
            problem(code, image?.name, placeholder);
          }
        }
        if (item.kind === "graphic" || item.image) {
          collectImage(item.image, "missing-graphic", item.kind === "graphic");
        }
        if (item.alternateImage) collectImage(item.alternateImage, "missing-alternate-graphic", false);
      } else if (item.kind === "symbolic-io" && item.provenance.Text !== "script" && item.bindingResults?.Text?.status !== "resolved"
        && !(item.bindingResults?.Text?.status === "pending" && item.text)) {
        const binding = item.bindingResults?.Text;
        const code = binding?.status === "unresolved" ? binding.code ?? "missing-text-list" : "missing-text-list";
        problem(code, typeof item.raw.ResourceList === "string" ? item.raw.ResourceList : undefined);
      } else if (item.kind === "unsupported") {
        problem("unsupported-item", item.objectType);
      } else if (item.kind === "io" && item.field && !supportsIoFormat(item.field.format)) {
        problem("unsupported-io-format", item.field.format, false);
      } else if ((item.kind === "polyline" || item.kind === "polygon") && !item.points?.length) {
        problem("missing-shape-points", item.objectType);
      }
      const unchanged = reusable && node.item === reusable.item && node.children === reusable.children
        && node.authorizationRequired === reusable.authorizationRequired
        && node.disabledByParent === reusable.disabledByParent
        && node.visible === reusable.visible && node.ownVisible === reusable.ownVisible
        && node.hiddenByOverride === reusable.hiddenByOverride && node.previewOpacity === reusable.previewOpacity
        && node.placeholder?.code === reusable.placeholder?.code && node.placeholder?.detail === reusable.placeholder?.detail
        && node.embed?.screen === reusable.embed?.screen && node.embed?.nodes === reusable.embed?.nodes
        && node.embed?.faceplate?.tagScope === reusable.embed?.faceplate?.tagScope;
      const final = unchanged ? reusable : node;
      byId.set(id, final);
      nodes.push(final);
    }
    const previousChildren = parentId === null ? live?.previous?.nodes :
      (items === live?.previous?.byId.get(parentId)?.embed?.screen.items
        ? live?.previous?.byId.get(parentId)?.embed?.nodes : live?.previous?.byId.get(parentId)?.children);
    return previousChildren?.length === nodes.length && nodes.every((node, index) => node === previousChildren[index])
      ? previousChildren : nodes;
  }

  const nodes = materializeScreen(screen, [screen], [], [], null, { visible: true });
  const previousImages = live?.previous?.images;
  const unchangedImages = previousImages?.size === images.size
    && [...images].every(([path, entry]) => previousImages.get(path) === entry);
  const previousVisibleImages = live?.previous?.visibleImages;
  const unchangedVisibleImages = previousVisibleImages?.size === visibleImages.size
    && [...visibleImages].every((path) => previousVisibleImages.has(path));
  const scriptOverrides = prunedOverrides ?? live?.scriptOverrides;
  return { screen, nodes, byId, layers, visibility, issues, images: unchangedImages ? previousImages : images,
    visibleImages: unchangedVisibleImages ? previousVisibleImages : visibleImages,
    ...(live && { dependencies, flashPhases: phases, scriptsRunning: live.scriptsRunning ?? false }),
    ...(scriptOverrides && { scriptOverrides }),
    ...(live?.scriptResults && { scriptResults: live.scriptResults }),
    ...(live?.instanceNamespace !== undefined && { instanceNamespace: live.instanceNamespace }) };
}

export function updateViewScene(previous: ViewScene, model: RenderModel, entries: ReadonlyMap<string, BundleEntry>,
  preview: ViewPreview | undefined, resolver: LiveResolver, changed: readonly TagRef[],
  phases = previous.flashPhases ?? firstFlashPhases, dirtyNodeIds: readonly string[] = [],
  scriptOverrides = previous.scriptOverrides, scriptResults = previous.scriptResults): ViewScene {
  const dirty = new Set(dirtyNodeIds);
  for (const ref of changed) {
    for (const id of previous.dependencies?.byTag.get(tagRefKey(ref)) ?? []) dirty.add(id);
  }
  for (const [rate, ids] of previous.dependencies?.byFlash ?? []) {
    if (phases[rate] !== previous.flashPhases?.[rate]) for (const id of ids) dirty.add(id);
  }
  return dirty.size
    ? buildViewScene(previous.screen, model, entries, undefined, preview, {
      resolver, previous, dirty, phases, scriptsRunning: previous.scriptsRunning ?? false,
      ...(scriptOverrides && { scriptOverrides }),
      ...(scriptResults && { scriptResults }),
      ...(previous.instanceNamespace !== undefined && { instanceNamespace: previous.instanceNamespace }),
    })
    : previous;
}

const issueLabels: Readonly<Record<string, string>> = {
  "missing-faceplate": "Faceplate unavailable",
  "missing-screen": "Screen unavailable",
  "embed-cycle": "Recursive screen or faceplate",
  "embed-limit": "Embedded screen or faceplate limit reached",
  "missing-graphic": "Graphic unavailable",
  "missing-alternate-graphic": "Alternate graphic unavailable",
  "graphic-read": "Graphic could not be loaded",
  "missing-text-list": "Text list unavailable",
  "unsupported-item": "Unsupported item",
  "unsupported-io-format": "Unsupported I/O format",
  "missing-shape-points": "Shape points unavailable",
};

export function viewIssueText({ code, message, detail }: ViewIssue): string {
  const label = message ?? (Object.hasOwn(issueLabels, code) ? issueLabels[code] : undefined) ?? code;
  return detail ? `${label} · ${detail}` : label;
}
