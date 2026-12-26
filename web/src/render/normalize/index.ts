import type { OpenedBundle } from "../../bundle";
import type { FaceplateChildLink, FaceplateListRemapping, GraphicsIndexEntry, ScreenNode, ScreenView } from "../../generated/types";
import {
  normalizeScriptItemWrite, scriptFillDirection, scriptItemFields, scriptItemRenderValue, type ScriptItemValue,
} from "../../scripts/scriptItemValues";
import { createAtRestResolver, fontItalicDynamization } from "../bindings";
import { precisionLossCode } from "../bindings/scalarValues";
import { measuredDefaultsFor } from "../defaults";
import {
  approximateLineDashCode,
  inferredIoFieldModeCode,
  localizedText,
  normalizeAppearance,
  type ScreenResources,
} from "./appearance";
import { normalizeContainer, normalizeWindow } from "./embedding";
import { faceplateListRemapper } from "./faceplateLists";
import { applyScriptGeometry, hasGeometryProperty, normalizeGeometry } from "./geometry";
import { RenderProperties } from "./properties";
import type {
  RawProperties,
  RenderBox,
  RenderDiagnostic,
  RenderDialect,
  RenderItem,
  RenderKind,
  RenderLayer,
  RenderModel,
  RenderScreen,
  RenderBindingInput,
  ResolveRenderProperties,
} from "./types";
import {
  booleanValue,
  numberValue,
  parseColor,
  parseFillPattern,
  parseVerticalAlignment,
  record,
  stringValue,
} from "./values";

export type * from "./types";
export { invalidEnumValueCode } from "./properties";
export { parseColor, parseFont } from "./values";

const kinds: Readonly<Record<string, RenderKind>> = {
  HmiGroup: "group",
  HmiRectangle: "rectangle",
  HmiLine: "line",
  HmiPolyline: "polyline",
  HmiPolygon: "polygon",
  HmiCircle: "circle",
  HmiEllipse: "ellipse",
  HmiCircularArc: "circular-arc",
  HmiEllipticalArc: "elliptical-arc",
  HmiCircleSegment: "circular-segment",
  HmiEllipseSegment: "elliptical-segment",
  HmiTextItem: "text",
  HmiTextBox: "text",
  HmiButton: "button",
  HmiToggleSwitch: "control",
  HmiBar: "control",
  HmiSlider: "control",
  HmiCheckBoxGroup: "control",
  HmiClock: "control",
  HmiIOField: "io",
  HmiSymbolicIOField: "symbolic-io",
  HmiGraphicView: "graphic",
  HmiFaceplateContainer: "faceplate",
  HmiScreenWindow: "window",
};

interface NormalizeContext {
  sourcePath: string;
  dialect: RenderDialect;
  languages: readonly string[];
  resources?: ScreenResources | undefined;
  converters: RawProperties;
  hasEntry: (path: string) => boolean;
  projectGraphics?: ProjectGraphics | undefined;
  resolveProperties?: ResolveRenderProperties | undefined;
  localTags?: readonly unknown[];
  interfacePartIds?: ReadonlySet<number>;
  childFaceplates?: ReadonlyMap<string, FaceplateChildLink>;
  remapLists?: ReturnType<typeof faceplateListRemapper>;
}

const itemContexts = new WeakMap<RenderItem, NormalizeContext>();

export function bindingInput(
  item: RenderItem,
  localTags?: readonly unknown[],
): RenderBindingInput {
  const { raw, bindings, dialect, sourcePath, objectType } = item;
  const context = itemContexts.get(item);
  const tags = localTags ?? context?.localTags;
  return {
    raw,
    bindings,
    dialect,
    sourcePath,
    objectType,
    converters: context?.converters ?? {},
    ...(tags && { localTags: tags }),
  };
}

interface ItemInput {
  id: string;
  name: string;
  objectType: string;
  layer: number;
  layerId?: string;
  order: number;
  layerVisible: boolean;
  raw: RawProperties;
  projected?: RenderBox;
  faceplateType?: string | null;
  definitionPath?: string | null;
  children: readonly RenderItem[];
}

type RenderBundleSource = Pick<
  OpenedBundle,
  "manifest" | "screens" | "faceplates" | "graphics"
> & {
  entries?: ReadonlyMap<string, unknown>;
  screenLibraries?: ReadonlyMap<string, ScreenResources>;
  tagTables?: OpenedBundle["tagTables"];
};

interface ProjectGraphics {
  paths: ReadonlyMap<string, string>;
  issues: ReadonlyMap<string, string>;
}

const projectGraphicPrefix = "GraphicCollection.";

// Keep in sync with GraphicsIndex.ResolveKeys and the decision table in docs/architecture.md.
function resolveProjectGraphics(index: RenderBundleSource["graphics"]): ProjectGraphics {
  const matches = new Map<string, GraphicsIndexEntry>();
  const issues = new Map<string, string>();
  for (const entry of index?.graphics ?? []) {
    const key = entry.name ?? `graphic-${entry.id}`;
    if (issues.has(key)) continue;
    if (matches.has(key)) {
      matches.delete(key);
      issues.set(key, `${projectGraphicPrefix}${key} identifies more than one graphic in this bundle.`);
    } else {
      matches.set(key, entry);
    }
  }
  const exclusions = new Set([
    "invalid-graphic", "unsupported-graphic", "unsupported-image-locale", "graphic-reference-unreadable",
  ]);
  for (const { code, name, id, message } of index?.diagnostics ?? []) {
    if (name === undefined) continue;
    const entry = matches.get(name);
    const blocked = code === "graphic-name-conflict"
      ? entry?.name == null || id === undefined || id === entry.id
      : exclusions.has(code) && id !== undefined;
    if (blocked && !issues.has(name)) {
      matches.delete(name);
      const reference = projectGraphicPrefix + name;
      issues.set(name, message.includes(reference) ? message : `${reference}: ${message}`);
    }
  }
  for (const { name, message } of index?.diagnostics ?? []) {
    if (name !== undefined && !issues.has(name)) issues.set(name, message);
  }
  const paths = new Map([...matches].map(([key, entry]) => [key, entry.file]));
  return { paths, issues };
}

function isRelativePath(path: string): boolean {
  return (
    !/[\\:\0]/.test(path) &&
    path
      .split("/")
      .every((part) => part !== "" && part !== "." && part !== "..")
  );
}

function graphicPath(
  name: string,
  context: NormalizeContext,
): string | undefined {
  if (name.startsWith(projectGraphicPrefix)) {
    const path = context.projectGraphics?.paths.get(
      name.slice(projectGraphicPrefix.length),
    );
    return path && isRelativePath(path) && context.hasEntry(path)
      ? path
      : undefined;
  }
  if (!isRelativePath(name)) return undefined;
  const directory = context.sourcePath.slice(
    0,
    context.sourcePath.lastIndexOf("/") + 1,
  );
  const path = context.dialect === "faceplate" ? directory + name : name;
  return context.hasEntry(path) ? path : undefined;
}

function missingProjectGraphic(
  name: string,
  context: NormalizeContext,
): string | undefined {
  if (!name.startsWith(projectGraphicPrefix)) return undefined;
  const projectName = name.slice(projectGraphicPrefix.length);
  return (
    context.projectGraphics?.issues.get(projectName) ??
    `${name} is missing from this bundle.`
  );
}

function diagnoseGraphics(
  item: Pick<RenderItem, "image" | "alternateImage">,
  props: RenderProperties,
  context: NormalizeContext,
  changed?: ReadonlySet<string>,
) {
  for (const [image, property, code] of [
    [item.image, "Graphic", "missing-graphic"],
    [item.alternateImage, "AlternateGraphic", "missing-alternate-graphic"],
  ] as const) {
    if (!image || image.path || (changed && !changed.has(property))) continue;
    const message = missingProjectGraphic(image.name, context);
    if (message) props.diagnostics.push({ code, property, message });
  }
}

function bindingsOf(
  raw: RawProperties,
  dialect: RenderDialect,
): readonly unknown[] {
  const source = record(dialect === "faceplate" ? raw.dynamics : raw.Dynamics);
  const bindings = Object.entries(source ?? {}).map(([property, definition]) => ({
    property,
    definition,
  }));
  const italic = fontItalicDynamization(raw, dialect);
  if (italic && !bindings.some(({ property }) => property === "Font.Italic")) {
    bindings.push({ property: "Font.Italic", definition: italic });
  }
  return bindings;
}

function containerProperties(
  raw: RawProperties,
  context: NormalizeContext,
): RawProperties {
  const entries = Object.entries(record(raw[".CustomProperties"]) ?? {});
  return Object.fromEntries(
    entries.flatMap(([field, entry]): [string, unknown][] => {
      if (!field.startsWith(".") || field.length < 2) return [];
      const name = field.slice(1);
      const property = record(entry);
      if (typeof property?.Tag === "string" && property.Tag.length > 0)
        return [[name, { tag: property.Tag }]];
      if (
        !property ||
        !Object.hasOwn(property, "Value") ||
        property.Value === null
      )
        return [];
      const value = property.Value;
      if (typeof value !== "string" || !/^TextLibrary\./i.test(value))
        return [[name, value]];
      const translated = localizedText(
        value,
        context.resources,
        context.languages[0],
      );
      return translated ? [[name, translated]] : [];
    }),
  );
}

// A named property link references a part on the parent faceplate, not the
// container itself. Keep these links separate from literal values and tag aliases.
function interfacePartIds(parts: unknown): ReadonlySet<number> {
  const ids = new Set<number>();
  const seen = new Set<number>();
  for (const raw of Array.isArray(parts) ? parts : []) {
    const part = record(raw);
    const id = part?.elementId;
    if (typeof id !== "number" || !Number.isSafeInteger(id) || id < 0) continue;
    if (seen.has(id)) ids.delete(id);
    else if (part?.type === "HmiDynamicPropertyPart" && part.property === 52) ids.add(id);
    seen.add(id);
  }
  return ids;
}

function containerPropertyLinks(
  parts: unknown, sourceIds: ReadonlySet<number>, values: RawProperties, diagnostics: RenderDiagnostic[],
): Readonly<Record<string, string>> | undefined {
  const links = new Map<string, string>();
  for (const raw of Array.isArray(parts) ? parts : []) {
    const part = record(raw);
    for (const [target, entry] of Object.entries(record(part?.dynamics) ?? {})) {
      const binding = record(entry);
      const link = record(binding?.propertyLinkDynamic);
      const source = record(link?.optionalName)?.name;
      if (
        part?.type !== "HmiDynamicPropertyPart" || part.property !== 52 ||
        binding?.dynamicType !== "PropertyLinkDynamic" || binding.valueConverter != null ||
        binding.flags !== 1 || !target || record(binding.optionalName)?.name !== target ||
        link?.flags !== 1 || link.sourcePropertyId !== "_NAMED_PROPERTY_" ||
        typeof link.sourceScreenItemElemtId !== "number" || !sourceIds.has(link.sourceScreenItemElemtId) ||
        typeof source !== "string" || !source || links.has(target) || Object.hasOwn(values, target)
      ) {
        diagnostics.push({
          code: "unsupported-interface-link", property: target,
          message: "The nested faceplate property link could not be resolved.",
        });
        return undefined;
      }
      links.set(target, source);
    }
  }
  return links.size ? Object.fromEntries(links) : undefined;
}

function projectionOrder(left: RenderItem, right: RenderItem): number {
  return left.layer - right.layer || left.order - right.order;
}

function elementId(value: unknown): string | undefined {
  if (typeof value === "string" && value !== "") return value;
  return typeof value === "number" && Number.isSafeInteger(value)
    ? String(value)
    : undefined;
}

function normalizeItem(
  input: ItemInput,
  context: NormalizeContext,
): RenderItem {
  const { id, name, objectType, raw, children } = input;
  const { sourcePath, dialect, converters, localTags } = context;
  const kind = Object.hasOwn(kinds, objectType)
    ? (kinds[objectType] ?? "unsupported")
    : "unsupported";
  const bindings = bindingsOf(raw, dialect);
  const resolved = context.resolveProperties?.({
    raw,
    bindings,
    dialect,
    sourcePath,
    objectType,
    converters,
    ...(localTags !== undefined ? { localTags } : {}),
  });
  const props = new RenderProperties(
    raw,
    resolved?.overrides ?? {},
    resolved?.diagnostics ?? [],
    undefined,
    undefined,
    measuredDefaultsFor(dialect, objectType),
  );
  const geometry = normalizeGeometry(props, kind, input.projected);
  const appearance = normalizeAppearance(props, kind, {
    dialect,
    objectType,
    languages: context.languages,
    resources: context.resources,
    graphicPath: (graphic) => graphicPath(graphic, context),
  });
  readDynamizableAppearance(props, kind, appearance);
  diagnoseGraphics(appearance, props, context);
  const ownVisible = props.take("Visible", booleanValue, true);
  props.take("Enabled", booleanValue, true);
  const visible = ownVisible && input.layerVisible;
  const layer = props.store("Layer", input.layer, "explicit");
  if (kind === "unsupported") {
    props.diagnostics.push({
      code: "unsupported-type",
      message: `No renderer is available for ${objectType}.`,
    });
  }
  if (kind === "symbolic-io") {
    const reference = props.take("ResourceList", stringValue, "");
    props.diagnostics.push({
      code: "missing-text-list",
      property: "ResourceList",
      message: reference
        ? `Text list unavailable: ${reference}`
        : "The symbolic I/O field has no available text list.",
    });
  }

  const item: RenderItem = {
    id,
    name,
    sourcePath,
    objectType,
    dialect,
    kind,
    layer,
    order: input.order,
    visible,
    ownVisible,
    ...geometry,
    ...appearance,
    raw,
    effective: props.effective,
    provenance: props.provenance,
    bindings,
    children,
    diagnostics: props.diagnostics,
    ...(input.layerId === undefined ? {} : { layerId: input.layerId }),
    ...(input.layerVisible ? {} : { hiddenByLayer: true }),
    ...(resolved?.results !== undefined
      ? { bindingResults: resolved.results }
      : {}),
  };
  if (kind === "faceplate") {
    const type = input.faceplateType ?? stringValue(raw.ContainedType) ?? "";
    const interfaceValues = containerProperties(raw, context);
    const interfaceLinks = context.interfacePartIds &&
      containerPropertyLinks(raw.parts, context.interfacePartIds, interfaceValues, props.diagnostics);
    item.faceplate = normalizeContainer(props, {
      type,
      interface: interfaceValues,
      ...(interfaceLinks && { interfaceLinks }),
      ...(input.definitionPath ? { definitionPath: input.definitionPath } : {}),
    });
  }
  if (kind === "window") item.window = normalizeWindow(props);
  if (objectType === "HmiCheckBoxGroup") {
    item.controlTexts = Object.fromEntries(Object.entries(record(raw.SelectionItems) ?? {}).flatMap(([key, part]) => {
      const text = localizedText(record(part)?.Text, context.resources, context.languages[0]);
      return text ? [[key, text] as const] : [];
    }));
  }
  if (dialect === "faceplate") applyCompiledRestrictions(item, props.diagnostics);
  itemContexts.set(item, context);
  return item;
}

function readDynamizableAppearance(props: RenderProperties, kind: RenderKind, appearance: ReturnType<typeof normalizeAppearance>): void {
  if (kind === "text" || kind === "button" || kind === "io" || kind === "symbolic-io") {
    const raw = props.raw["Font.Italic"] ?? record(props.raw.Font)?.Italic;
    const italic = props.take("Font.Italic", booleanValue, appearance.style.font.italic, raw);
    if (props.provenance["Font.Italic"] !== "fallback") {
      appearance.style.font = { ...appearance.style.font, italic };
      if (appearance.fonts) appearance.fonts = Object.fromEntries(
        Object.entries(appearance.fonts).map(([language, font]) => [language, { ...font, italic }]),
      );
    }
  }
  if (Object.hasOwn(props.measured, "FillDirection") || Object.hasOwn(props.raw, "FillDirection")) {
    props.take<string | number>("FillDirection", scriptFillDirection, "BottomToTop");
  }
}

/** Reinterpret linked values with the same parsers while retaining the other at-rest values. */
export function applyRenderProperties(
  item: RenderItem,
  overrides: RawProperties,
  diagnostics: readonly RenderDiagnostic[] = [],
  results?: RenderItem["bindingResults"],
  options: { source?: "binding" | "script"; lastRendered?: RenderItem } = {},
): RenderItem {
  const { source: overrideSource = "binding", lastRendered } = options;
  if (
    Object.keys(overrides).length === 0 &&
    diagnostics.length === 0 &&
    !results
  )
    return item;
  const reset = new Set(
    Object.entries(results ?? {}).flatMap(([property, result]) =>
      result.status === "unresolved" ? [property] : [],
    ),
  );
  const changed = new Set([...Object.keys(overrides), ...reset]);
  const geometryChanged = hasGeometryProperty([...changed]);
  const windowChanged =
    item.window && (changed.has("Screen") || changed.has("Adaption"));
  const faceplate = item.faceplate;
  const faceplateChanged =
    faceplate && (changed.has("ContainedType") || changed.has("Adaption"));
  const previousDiagnostics = item.diagnostics.filter(({ code, property }) => {
    if (code === inferredIoFieldModeCode || code === approximateLineDashCode) return false;
    if (
      geometryChanged &&
      overrideSource === "binding" &&
      (code === "missing-geometry" || code === "missing-points")
    )
      return false;
    if (overrideSource === "script" && code === "missing-geometry" && (changed.has("Width") || changed.has("Height")))
      return false;
    if ((windowChanged || faceplateChanged) && code === "adaption-preview")
      return false;
    if ((code === "missing-graphic" || code === "missing-alternate-graphic") && property && changed.has(property))
      return false;
    if (
      item.kind === "symbolic-io" &&
      (results?.Text || overrideSource === "script" && changed.has("Text")) &&
      code === "missing-text-list"
    )
      return false;
    return (
      property === undefined ||
      !results ||
      !Object.hasOwn(results, property) ||
      (code !== "unresolved-tag" && code !== "binding-not-evaluated" && code !== precisionLossCode)
    );
  });
  const props = new RenderProperties(
    item.raw,
    overrides,
    [...previousDiagnostics, ...diagnostics],
    item,
    reset,
    measuredDefaultsFor(item.dialect, item.objectType),
    overrideSource,
    lastRendered,
  );
  const context = itemContexts.get(item);
  const appearance = normalizeAppearance(
    props,
    item.kind,
    {
      dialect: item.dialect,
      objectType: item.objectType,
      languages: context?.languages ?? Object.keys(item.text ?? {}),
      resources: context?.resources,
      ...(context && {
        graphicPath: (graphic: string) => graphicPath(graphic, context),
      }),
    },
    item,
  );
  readDynamizableAppearance(props, item.kind, appearance);
  if (context) diagnoseGraphics(appearance, props, context, changed);
  const ownVisible = props.take("Visible", booleanValue, true);
  props.take("Enabled", booleanValue, true);
  const visible = ownVisible && !item.hiddenByLayer;
  const updated: RenderItem = {
    ...item,
    ...appearance,
    visible,
    ownVisible,
    effective: props.effective,
    provenance: props.provenance,
    diagnostics: props.diagnostics,
    ...(results
      ? { bindingResults: { ...item.bindingResults, ...results } }
      : {}),
  };
  if (changed.has("Text") && !appearance.text) delete updated.text;
  if (changed.has("AlternateText") && !appearance.alternateText)
    delete updated.alternateText;
  if (!appearance.image) delete updated.image;
  if (!appearance.alternateImage) delete updated.alternateImage;
  if (geometryChanged) {
    const geometry = overrideSource === "script" ? applyScriptGeometry(props, item) : normalizeGeometry(props, item.kind);
    if (!geometry.points) delete updated.points;
    if (!geometry.arc) delete updated.arc;
    if (!geometry.transform) delete updated.transform;
    Object.assign(updated, geometry);
  }
  if (windowChanged) updated.window = normalizeWindow(props);
  if (faceplateChanged)
    updated.faceplate = normalizeContainer(props, faceplate);
  if (context) itemContexts.set(updated, context);
  return updated;
}

export function scriptItemWritableFields(item: RenderItem): readonly string[] {
  return scriptItemFields.filter((property) => {
    switch (property) {
      case "Left":
      case "Top":
      case "Width":
      case "Height":
        return true;
      case "AlternateText":
      case "AlternateGraphic":
        return item.kind === "button";
      case "Graphic":
        return item.kind === "graphic" || item.kind === "button";
      case "AlternateBackColor":
        return Object.hasOwn(item.effective, "BackColor");
      default:
        return Object.hasOwn(item.effective, property);
    }
  });
}

export function readScriptItemValue(item: RenderItem, property: string, language: string): ScriptItemValue | undefined {
  switch (property) {
    case "Name":
      return item.name;
    case "Visible":
      return item.ownVisible ?? item.visible;
    case "Left":
      return item.box.x;
    case "Top":
      return item.box.y;
    case "Width":
      return item.box.width;
    case "Height":
      return item.box.height;
    case "Text":
    case "AlternateText": {
      const translations = property === "Text" ? item.text : item.alternateText;
      if (!translations) return "";
      const base = language.split("-")[0]?.toLowerCase();
      const related = Object.entries(translations).find(([culture]) => culture.split("-")[0]?.toLowerCase() === base);
      return translations[language] ?? related?.[1] ?? Object.values(translations)[0] ?? "";
    }
    case "Graphic":
      return item.image?.name ?? "";
    case "AlternateGraphic":
      return item.alternateImage?.name ?? "";
    default:
      return normalizeScriptItemWrite(property, item.effective[property]);
  }
}

export function applyScriptItemProperties(item: RenderItem, writes: RawProperties): RenderItem {
  const writable = new Set(scriptItemWritableFields(item));
  const overrides = new Map<string, unknown>();
  const diagnostics: RenderDiagnostic[] = [];
  for (const [property, input] of Object.entries(writes)) {
    if (!writable.has(property)) {
      diagnostics.push({ code: "unsupported-script-property", property, message: `Unknown item property ${property}.` });
      continue;
    }
    const value = normalizeScriptItemWrite(property, input);
    if (value === undefined) {
      diagnostics.push({ code: "invalid-property", property, message: `Cannot render the value of ${property}.` });
      continue;
    }
    overrides.set(property, scriptItemRenderValue(property, value));
  }
  return applyRenderProperties(item, Object.fromEntries(overrides), diagnostics, undefined, { source: "script" });
}

function screenBackground(
  props: RenderProperties,
  dialect: RenderDialect,
): string {
  const color = props.take(
    "BackColor",
    parseColor,
    dialect === "faceplate" ? "transparent" : "#f8fafc",
  );
  const pattern = props.take("BackFillPattern", parseFillPattern, "solid");
  return pattern === "transparent" ? "transparent" : color;
}

function screenItems(
  root: ScreenNode,
  context: NormalizeContext,
): { items: RenderItem[]; layers: RenderLayer[] } {
  const layers: RenderLayer[] = [];

  function visit(
    nodes: readonly ScreenNode[],
    activeLayer: { id?: string; index: number; visible: boolean },
    topLevel: boolean,
  ): RenderItem[] {
    return nodes
      .flatMap((node, order) => {
        if (node.kind === "layer") {
          const index = Number(/\d+$/.exec(node.name)?.[0] ?? order);
          const visible = activeLayer.visible
            ? node.visible
            : (booleanValue(node.properties.Visible) ?? true);
          const layer = {
            id: node.id,
            name: node.name,
            visible,
            ...(activeLayer.id === undefined
              ? {}
              : { parentLayerId: activeLayer.id }),
          };
          layers.push(layer);
          return visit(
            node.children,
            { id: layer.id, index, visible: activeLayer.visible && visible },
            true,
          );
        }
        const {
          id,
          name,
          objectType,
          properties,
          geometry,
          faceplateType,
          faceplate,
        } = node;
        const definitionPath =
          faceplate?.status === "resolved" ? faceplate.path : undefined;
        const children = visit(node.children, activeLayer, false);
        return [
          normalizeItem(
            {
              id,
              name,
              objectType,
              layer: activeLayer.index,
              order,
              layerVisible: activeLayer.visible,
              raw: properties,
              faceplateType,
              children,
              ...(activeLayer.id === undefined
                ? {}
                : { layerId: activeLayer.id }),
              ...(definitionPath ? { definitionPath } : {}),
              // The wireframe's projected geometry is in screen coordinates. Prefer exported local geometry.
              ...(topLevel &&
              geometry &&
              !geometry.points &&
              !numberValue(properties.RotationAngle)
                ? { projected: geometry }
                : {}),
            },
            context,
          ),
        ];
      })
      .sort(projectionOrder);
  }
  const items = visit(root.children, { index: 0, visible: root.visible }, true);
  return { items, layers };
}

export function normalizeScreen(
  screen: ScreenView,
  languages: readonly string[],
  resources?: ScreenResources,
  hasEntry: (path: string) => boolean = () => false,
  resolveProperties?: ResolveRenderProperties,
  projectGraphics?: ProjectGraphics,
): RenderScreen {
  const { root, name, sourcePath, width, height } = screen;
  const context: NormalizeContext = {
    sourcePath,
    languages,
    resources,
    dialect: "screen",
    hasEntry,
    resolveProperties,
    projectGraphics,
    converters: record(root.properties.ValueConverters) ?? {},
  };
  const props = new RenderProperties(
    root.properties,
    {},
    [],
    undefined,
    undefined,
    measuredDefaultsFor("screen", "HmiScreen"),
  );
  const background = screenBackground(props, "screen");
  const verticalAlignment = props.take("VerticalAlignment", parseVerticalAlignment, "top");
  props.store(
    "Width",
    width,
    Object.hasOwn(root.properties, "Width") ? "explicit" : "fallback",
  );
  props.store(
    "Height",
    height,
    Object.hasOwn(root.properties, "Height") ? "explicit" : "fallback",
  );
  return {
    id: sourcePath,
    name,
    sourcePath,
    width,
    height,
    background,
    verticalAlignment,
    languages,
    ...screenItems(root, context),
    rootVisible: root.visible,
    provenance: props.provenance,
  };
}

// Match RdfReadBudget.MaxDepth and RdfCompiledScreenReader.MaximumRecords.
const maxPartDepth = 8;
const maxParts = 65_536;

// Keep compiled restrictions independent of Enabled, which bindings or scripts may override.
function requiresAuthorization(properties: RawProperties, parts: unknown): boolean {
  let remaining = maxParts;
  function restricted(value: unknown, children: unknown, depth: number): boolean {
    if (value != null && value !== "None") return true;
    if (children == null) return false;
    // An incomplete or oversized subtree cannot establish that the object is unrestricted.
    if (!Array.isArray(children) || children.length > remaining) return true;
    if (depth >= maxPartDepth) return children.length > 0;
    remaining -= children.length;
    return children.some((child: unknown) => {
      const part = record(child);
      return !part || restricted(record(part.properties)?.Authorization, part.parts, depth + 1);
    });
  }
  return restricted(properties.Authorization, parts, 0);
}

function applyCompiledRestrictions(item: RenderItem, diagnostics: RenderDiagnostic[]): void {
  if (requiresAuthorization(item.raw, item.raw.parts)) item.authorizationRequired = true;
  for (const [property, definition] of Object.entries(record(item.raw.dynamics) ?? {})) {
    const tag = record(record(definition)?.tagDynamic);
    if (!tag) continue;
    const bidirectional = stringValue(tag.direction)?.toLowerCase() === "bidirectional";
    const quality = booleanValue(tag.affectsCurrentQuality) === true;
    if (bidirectional) {
      diagnostics.push({
        code: "read-only-binding", property,
        message: "The simulator reads this compiled bidirectional binding but cannot write back to its tag.",
      });
    }
    if (quality) {
      diagnostics.push({
        code: "unsupported-tag-quality", property,
        message: "The simulator displays the value without propagating compiled tag quality.",
      });
    }
    if (property === "ProcessValue" && (bidirectional || quality || tag.twoWay === false)) {
      item.processValueReadOnly = true;
    }
  }
}

function faceplateItems(
  elements: unknown,
  root: RawProperties,
  context: NormalizeContext,
): RenderItem[] {
  const itemEntries = Array.isArray(elements) ? elements : [];
  const entries = itemEntries.flatMap((element, index) => {
    const raw = record(element);
    return raw
      ? [{ id: elementId(raw.elementId) ?? `item-${index}`, raw, index }]
      : [];
  });
  const byId = new Map(entries.map((entry) => [entry.id, entry]));
  const parentOf = new Map<string, string>();
  const childrenOf = new Map<string, string[]>();
  const orderedLayers = Array.isArray(root.parts) ? root.parts : [];
  const layerOrder = new Map<string, number>();
  for (const part of orderedLayers) {
    const layer = record(part);
    const id = elementId(layer?.elementId);
    if (layer?.type === "HmiLayerPart" && id !== undefined)
      layerOrder.set(id, layerOrder.size);
  }

  for (const { id, raw } of entries) {
    if (raw.type !== "HmiGroup") continue;
    const children = record(record(raw.properties)?.ContainedItems)?.item;
    if (!Array.isArray(children)) continue;
    for (const reference of children) {
      const child = elementId(reference);
      if (
        child === undefined ||
        !byId.has(child) ||
        child === id ||
        parentOf.has(child)
      )
        continue;
      let ancestor = parentOf.get(id);
      while (ancestor !== undefined && ancestor !== child)
        ancestor = parentOf.get(ancestor);
      if (ancestor === child) continue;
      parentOf.set(child, id);
      const orderedChildren = childrenOf.get(id) ?? [];
      orderedChildren.push(child);
      childrenOf.set(id, orderedChildren);
    }
  }

  function visit(
    entry: (typeof entries)[number],
    order: number,
    inheritedLayer: number,
  ): RenderItem {
    const { id, raw } = entry;
    const properties = record(raw.properties) ?? {};
    const rawLayer = numberValue(properties.Layer);
    const layer =
      rawLayer === undefined
        ? inheritedLayer
        : (layerOrder.get(String(rawLayer)) ?? rawLayer);
    const children = (childrenOf.get(id) ?? [])
      .flatMap((child, childOrder) => {
        const nested = byId.get(child);
        return nested ? [visit(nested, childOrder, layer)] : [];
      })
      .sort(projectionOrder);
    const link = context.childFaceplates?.get(id);
    const objectType = stringValue(raw.type) ?? stringValue(raw.$type) ?? "Unknown";
    const itemProperties = {
      ...properties,
      ...(raw.dynamics !== undefined ? { dynamics: raw.dynamics } : {}),
      ...(raw.parts !== undefined ? { parts: raw.parts } : {}),
      ...(raw.events !== undefined ? { events: raw.events } : {}),
    };
    return normalizeItem(
      {
        id,
        name: stringValue(properties.Name) ?? stringValue(raw.name) ?? id,
        objectType,
        raw: context.remapLists?.(itemProperties, objectType) ?? itemProperties,
        layer,
        order,
        layerVisible: true,
        children,
        ...(link && { faceplateType: link.containedType, definitionPath: link.path }),
      },
      context,
    );
  }

  return entries
    .filter(({ id }) => !parentOf.has(id))
    .map((entry) => visit(entry, entry.index, 0))
    .sort(projectionOrder);
}

export function normalizeFaceplate(
  definition: RawProperties,
  name: string,
  path: string,
  languages: readonly string[],
  hasEntry: (path: string) => boolean = () => false,
  resolveProperties?: ResolveRenderProperties,
  projectGraphics?: ProjectGraphics,
  children?: readonly FaceplateChildLink[],
  listRemappings?: readonly FaceplateListRemapping[],
): RenderScreen {
  const root = record(definition.faceplate) ?? {};
  const properties = record(root.properties) ?? {};
  const localTags = Array.isArray(definition.localTags)
    ? definition.localTags
    : [];
  const interfaceDefinitions = Array.isArray(definition.interface)
    ? definition.interface
    : [];
  const interfaceDefaults = Object.fromEntries(
    interfaceDefinitions.flatMap((raw): [string, unknown][] => {
      const entry = record(raw);
      if (
        typeof entry?.name !== "string" ||
        !Object.hasOwn(entry, "defaultValue")
      )
        return [];
      const compiledText = record(entry.defaultValue)?.text;
      return [
        [
          entry.name,
          compiledText !== undefined
            ? (localizedText(entry.defaultValue) ?? entry.defaultValue)
            : entry.defaultValue,
        ],
      ];
    }),
  );
  const context: NormalizeContext = {
    sourcePath: path,
    dialect: "faceplate",
    hasEntry,
    languages,
    converters: {},
    localTags,
    interfacePartIds: interfacePartIds(root.parts),
    resolveProperties,
    projectGraphics,
    ...(children && { childFaceplates: new Map(children.map(link => [link.itemId, link])) }),
    ...(listRemappings && { remapLists: faceplateListRemapper(listRemappings) }),
  };
  const props = new RenderProperties(properties, {}, []);
  const positive = (value: unknown) => {
    const number = numberValue(value);
    return number !== undefined && number > 0 ? number : undefined;
  };
  const width = props.take("Width", positive, 1);
  const height = props.take("Height", positive, 1);
  const background = screenBackground(props, "faceplate");
  return {
    id: path,
    name,
    sourcePath: path,
    width,
    height,
    background,
    languages,
    interfaceDefaults,
    localTags,
    interfaceDefinitions,
    items: faceplateItems(definition.screenItems, root, context),
    ...(requiresAuthorization(properties, root.parts) && { authorizationRequired: true }),
    provenance: props.provenance,
  };
}

export function normalizeBundle(
  bundle: RenderBundleSource,
  resolveProperties: ResolveRenderProperties = createAtRestResolver(
    bundle.tagTables ?? [],
  ),
): RenderModel {
  const { languages } = bundle.manifest;
  const hasEntry = (path: string) => bundle.entries?.has(path) ?? false;
  const projectGraphics = resolveProjectGraphics(bundle.graphics);
  const screens = bundle.screens.map((screen) =>
    normalizeScreen(
      screen,
      languages,
      bundle.screenLibraries?.get(screen.sourcePath),
      hasEntry,
      resolveProperties,
      projectGraphics,
    ),
  );
  const faceplates = new Map(
    [...bundle.faceplates].map(([path, faceplate]) => [
      path,
      normalizeFaceplate(
        faceplate.definition,
        faceplate.reference.type,
        path,
        languages,
        hasEntry,
        resolveProperties,
        projectGraphics,
        faceplate.reference.children,
        faceplate.reference.listRemappings,
      ),
    ]),
  );
  return { screens, faceplates };
}
