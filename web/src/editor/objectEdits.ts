import { isMap, isPair, isScalar, parseDocument, visit, type Pair, type Scalar, type YAMLMap } from "yaml";
import { getItemDescription, supportsItemCreation, supportsItemGeometry, type ItemProperty } from "./catalogue";
import { pcRuntimeCreationValues } from "./catalogue/pcRuntimeDefaults";
import { defaultCheckboxSelections, defaultThresholdParts, hasNumericControlValue, numericControlValue, type ControlLanguageProfile } from "./controlParts";
import type { InterfaceEventResolver } from "./faceplateEvents";
import { editFaceplateInterface, type SetFaceplateInterfaceOperation } from "./faceplateInterfaceEdits";
import { appendFlowProperty } from "./flowYaml";
import { validResourceReference, validateTiaName } from "./importDiagnostics";
import { editItemBinding } from "./itemBindings";
import { ClipboardReferences, type ClipboardTagReference, type ItemClipboard } from "./itemClipboard";
import { editItemGeometry } from "./itemGeometryEdits";
import { duplicateItemSeries, type DuplicateSeriesOperation } from "./itemSeries";
import { editPropertyScript, type SetPropertyScriptOperation } from "./itemPropertyScripts";
import { editLocalizedItem, newItemTextProfile, newItemTranslations, type LocalizedItemOperation } from "./localizedItemEdits";
import type { ObjectEditOperation } from "./objectEditOperations";
import { writeItemEvent } from "./objectEvents";
import { ObjectText } from "./objectText";
import { localGeometry } from "./projection/geometry";
import { decimal } from "./projection/yaml";
import type { ScreenEditResult, ScreenSourceFiles as ScreenFiles } from "./screenEdits";
import { sourceDocument, type EditValue } from "./sourcePatches";
import { entry, mapAt, reject, scalarAt, StructuralEditError, StructuralYaml } from "./structuralYaml";
import { editTypedProperty, normalizeTypedFlags, normalizeVciColor } from "./typedProperties";

export { isObjectOperation, isObjectOperationName, parseObjectOperation, type ObjectEditOperation } from "./objectEditOperations";

interface LocatedItem {
  name: string;
  type: string;
  key: Scalar;
  pair: Pair;
  item: YAMLMap;
  items: YAMLMap;
  parent: YAMLMap;
  layer: string;
  groupDepth: number;
}

const centered = new Set([
  "HmiCircle", "HmiEllipse", "HmiCircularArc", "HmiEllipticalArc", "HmiCircleSegment", "HmiEllipseSegment",
]);
const measuredCreation: Readonly<Record<string, Record<string, number>>> = pcRuntimeCreationValues;
function parseMapping(source: string): YAMLMap {
  const document = sourceDocument(source);
  if (document.errors.length || !isMap(document.contents)) return reject("invalid_screen_file", "The screen has invalid YAML.");
  visit(document, {
    Alias: () => reject("aliased_screen", "Structural edits do not support YAML aliases."),
  });
  return document.contents;
}

function indexLayers(layers: YAMLMap): LocatedItem[] {
  const all: LocatedItem[] = [];
  function collect(parent: YAMLMap, layer: string, groupDepth: number): void {
    const items = mapAt(parent, "Items");
    if (!items) return;
    for (const pair of items.items) {
      if (!isScalar(pair.key) || typeof pair.key.value !== "string" || !isMap(pair.value)) {
        return reject("invalid_item", "A screen item is not a named object mapping.");
      }
      const location = {
        name: pair.key.value, type: String(pair.value.get("ObjectType")), key: pair.key,
        pair, item: pair.value, items, parent, layer, groupDepth,
      };
      all.push(location);
      if (location.type === "HmiGroup") collect(pair.value, layer, groupDepth + 1);
    }
  }
  for (const { key, value } of layers.items) {
    if (isScalar(key) && typeof key.value === "string" && isMap(value)) collect(value, key.value, 0);
  }
  return all;
}

function findItem(items: readonly LocatedItem[], name: string, layer?: string, editEvent = false): LocatedItem {
  const matches = items.filter((item) => item.name === name && (layer === undefined || item.layer === layer));
  if (matches.length !== 1) {
    return reject(matches.length ? "ambiguous_item" : "item_not_found",
      matches.length ? `Several items are named ${name}. Supply its layer.` : `No item named ${name} exists in this location.`);
  }
  const item = matches[0]!;
  const canEditEvent = editEvent && getItemDescription(item.type)?.group === "event-only";
  if ((!supportsItemGeometry(item.type) && !canEditEvent) || item.groupDepth > 1) {
    return reject("locked_item", `${name} uses an unsupported object type or an unsupported nested group.`);
  }
  return item;
}

function nameKey(name: string): string {
  return name.normalize("NFC").toLowerCase();
}

function requireNewName(name: string, occupied: Iterable<string>): void {
  const problem = validateTiaName(name);
  if (problem) reject("invalid_tia_name", problem);
  if (Array.from(occupied).some((other) => nameKey(name) === nameKey(other))) {
    reject("duplicate_item", `An item with the name ${name} already exists in this screen.`);
  }
}

function descendants(all: readonly LocatedItem[], location: LocatedItem): LocatedItem[] {
  const nodes = new Set<YAMLMap>([location.item]);
  return all.filter(({ parent, item }) => {
    if (!nodes.has(parent)) return false;
    nodes.add(item);
    return true;
  });
}

export function editableGroupChild(type: string): boolean {
  return type !== "HmiGroup" && supportsItemGeometry(type);
}

function requireEditableChildren(children: readonly LocatedItem[]): void {
  if (children.some((child) => child.groupDepth > 1 || !editableGroupChild(child.type))) {
    return reject("locked_item", "A group contains an unsupported object or a nested group.");
  }
}

function containsQualifiedItem(value: string, name: string): boolean {
  return value.includes(`Items.${name}#`) || value.includes(`Items.${name}.`) ||
    value.endsWith(`Items.${name}`);
}

function requireUnreferenced(
  screen: YAMLMap, names: readonly string[], eventModule?: string, ignored?: YAMLMap,
): void {
  visit(screen, {
    Map: (_key, node) => node === ignored ? visit.SKIP : undefined,
    Scalar: (key, node, path) => {
      const value = node.value;
      if (typeof value !== "string" || key === "key") return;
      const property = path.at(-1);
      const isSource = isPair(property) && isScalar(property.key) && property.key.value === "Source";
      if (names.some((name) => containsQualifiedItem(value, name) ||
        (isSource && (value === name || value.startsWith(`${name}.`) || value.startsWith(`${name}#`))))) {
        return reject("item_reference_found", `An item is referenced by the screen value ${value}.`);
      }
    },
  });
  if (eventModule !== undefined && names.some((name) =>
    eventModule.includes(JSON.stringify(name)) || eventModule.includes(`'${name}'`) || eventModule.includes(`\`${name}\``))) {
    return reject("item_reference_found", "An item name is referenced by the screen event module.");
  }
}

function valueMatches(property: ItemProperty, value: EditValue | readonly string[]): boolean {
  switch (property.kind) {
    case "integer":
      return typeof value === "number" && Number.isInteger(value) && value >= -2147483648 && value <= 2147483647;
    case "number": return typeof value === "number" && Number.isFinite(value);
    case "boolean": return typeof value === "boolean";
    case "choice": return typeof value === "string" && property.choices?.values.includes(value) === true;
    case "color":
    case "text": return typeof value === "string" && Boolean(value.trim());
    case "reference": return validResourceReference(property.name, value);
    case "value": return !Array.isArray(value);
    case "structured":
      return property.name === "Points" && Array.isArray(value) &&
        value.every((point: string) => /^-?\d+,-?\d+$/u.test(point) &&
          point.split(",").every((coordinate) => Math.abs(Number(coordinate)) <= 2147483647));
    default: return false;
  }
}

function newItemFields(
  operation: Extract<ObjectEditOperation, { op: "addItem" }>, texts: ObjectText, textProfile?: ControlLanguageProfile,
): object {
  const { type } = operation;
  const description = getItemDescription(type);
  if (!description || !supportsItemCreation(type)) {
    return reject("unsupported_item_creation", type === "HmiGroup" ?
      "Use groupItems to create a group containing at least two items." : `Creation is not available for ${type}.`);
  }
  const fields: Record<string, EditValue | readonly string[] | object> = {
    ObjectType: type,
    ...(Object.hasOwn(measuredCreation, type) ? measuredCreation[type] : {}),
  };
  if (type === "HmiPolyline" || type === "HmiPolygon") fields.Points = ["0,0", "96,0", "96,48"];
  if (type === "HmiFaceplateContainer") fields.Adaption = "ScreenToWindow";
  if (type === "HmiIOField" || hasNumericControlValue(type)) fields.Thresholds = defaultThresholdParts();
  if (type === "HmiCheckBoxGroup") {
    if (!textProfile) return reject("invalid_text_language", "The checkbox requires a language for its choices.", "SelectionItems");
    fields.SelectionItems = defaultCheckboxSelections(texts, textProfile);
  }
  for (const [name, value] of Object.entries(operation.set ?? {})) {
    const property = description.properties.find((candidate) => candidate.vciPath.length === 1 && candidate.vciPath[0] === name);
    if (!property || name === "Text" || name === "AlternateText") {
      return reject("invalid_item_property", `${name} cannot be set to that value when creating ${type}.`, name);
    }
    let next: EditValue | readonly string[] | undefined;
    if (hasNumericControlValue(type) && name === "ProcessValue") next = numericControlValue(value);
    else if (description.group === "additional-control" && property.kind === "color") next = normalizeVciColor(value);
    else if (property.kind === "flags" && typeof value === "string") next = normalizeTypedFlags(property.choices?.values ?? [], value);
    else if (valueMatches(property, value)) next = value;
    if (next === undefined) {
      return reject("invalid_item_property", `${name} cannot be set to that value when creating ${type}.`, name);
    }
    if (["Width", "Height", "Radius", "RadiusX", "RadiusY"].includes(name) && Number(next) <= 0) {
      return reject("invalid_item_property", `${name} must be positive.`, name);
    }
    fields[name] = next;
  }
  if (type === "HmiFaceplateContainer" && !fields.ContainedType) {
    return reject("required_item_property", "Select an existing faceplate type.", "ContainedType");
  }
  if ((type === "HmiPolyline" || type === "HmiPolygon") &&
    (fields.Points as readonly string[]).length < (type === "HmiPolyline" ? 2 : 3)) {
    return reject("invalid_item_property", "This shape needs more points.", "Points");
  }
  if (type === "HmiFaceplateContainer" && (fields.Width === undefined || fields.Height === undefined)) {
    return reject("required_item_property", "Supply the faceplate container's Width and Height.");
  }
  if (operation.text !== undefined) {
    if (!description.properties.some(({ name }) => name === "Text")) {
      return reject("invalid_item_property", `${type} does not have a Text property.`, "Text");
    }
    if (!textProfile) return reject("invalid_text_language", "Supply the item's text languages.", "Text");
    fields.Text = texts.add(newItemTranslations(operation.text, textProfile), textProfile.defaultLanguage);
  }
  return fields;
}

function layerAt(layers: YAMLMap, name: string): YAMLMap {
  const layer = mapAt(layers, name);
  return layer?.get("ObjectType") === "HmiLayerPart" ? layer
    : reject("layer_not_found", `No layer named ${name} exists in the screen.`);
}

function contentIndent(yaml: StructuralYaml, location: LocatedItem): number {
  return yaml.indent(location.items);
}

function numericValue(map: YAMLMap, key: string): number | undefined {
  const value = map.get(key);
  return typeof value === "number" && Number.isFinite(value) ? value :
    typeof value === "string" ? decimal(value) : undefined;
}

function translated(
  yaml: StructuralYaml, location: LocatedItem, dx: number, dy: number,
): string {
  const axes = centered.has(location.type) ? ["CenterX", "CenterY"] : ["Left", "Top"];
  const updates: [Scalar, number][] = [];
  const append: Record<string, number> = {};
  for (const [index, delta] of [dx, dy].entries()) {
    if (delta === 0) continue;
    const name = axes[index]!;
    const old = location.item.has(name) ? numericValue(location.item, name) : 0;
    const newValue = (old ?? NaN) + delta;
    if (!Number.isInteger(newValue) || newValue < -2147483648 || newValue > 2147483647) {
      return reject("invalid_geometry", `${name} cannot be shifted to the new container.`, name);
    }
    const node = scalarAt(location.item, name);
    if (node) updates.push([node, newValue]);
    else append[name] = newValue;
  }
  const block = yaml.terminated(yaml.replaceScalars(yaml.pairSpan(location.pair), updates));
  return Object.keys(append).length === 0 ? block : block + yaml.generate(append, yaml.indent(location.item));
}

function requireUnrotated(location: LocatedItem): void {
  const dynamics = mapAt(location.item, "Dynamics");
  const transforms = ["Left", "Top", "CenterX", "CenterY", "RotationAngle",
    "RotationCenterPlacement", "RotationCenterX", "RotationCenterY"];
  const dynamicTransform = transforms.find((name) =>
    dynamics?.has(name) || dynamics?.items.some(({ value }) => isMap(value) && value.get("Property") === name));
  if (dynamicTransform) {
    reject("dynamic_position", `Cannot reparent an item with dynamic ${dynamicTransform}.`, dynamicTransform);
  }
  if (location.item.has("RotationAngle") && numericValue(location.item, "RotationAngle") !== 0) {
    reject("unsupported_group_transform", `Remove rotation from ${location.name} before grouping or ungrouping.`);
  }
}

function deletePatch(yaml: StructuralYaml, location: LocatedItem) {
  return {
    ...yaml.pairSpan(location.items.items.length === 1 ? entry(location.parent, "Items")! : location.pair),
    text: "",
  };
}

/** Apply one structural operation without serializing unrelated VCI entries. */
export function applyObjectOperation(
  files: ScreenFiles, screenName: string, operation: ObjectEditOperation, sourceStem = screenName,
  projectLanguages?: readonly string[],
  interfaceEvents?: InterfaceEventResolver,
): ScreenEditResult {
  try {
    const main = parseMapping(files.source);
    const screens = mapAt(main, "Screens");
    const screen = screens && mapAt(screens, screenName);
    if (!screen || screen.get("ObjectType") !== "HmiScreen") {
      return reject("screen_not_found", "No screen with this name exists in the source file.");
    }
    const yaml = new StructuralYaml(files.source);
    const layers = mapAt(screen, "Layers");
    if (!layers) return reject("invalid_screen_layers", "The screen does not have a Layers mapping.");
    const items = indexLayers(layers);
    if (operation.op === "pasteItems") {
      const result = pasteItems(files, yaml, layerAt(layers, operation.layer), items, operation.clipboard);
      parseMapping(result.source);
      if (result.textLibrary !== undefined && result.textLibrary !== files.textLibrary) parseMapping(result.textLibrary);
      if (result.fontLibrary !== undefined && result.fontLibrary !== files.fontLibrary) parseMapping(result.fontLibrary);
      return { ...result, diagnostics: [] };
    }
    if (operation.op === "duplicateSeries") {
      const location = findItem(items, operation.item, operation.layer);
      if (location.groupDepth) return reject("grouped_series_item", "Duplicate the whole group or choose a top-level screen item.");
      const children = location.type === "HmiGroup" ? descendants(items, location) : [];
      requireEditableChildren(children);
      const result = duplicateItemSeries(files, yaml, location, children, items.map(({ name }) => name), operation);
      parseMapping(result.source);
      if (result.textLibrary !== undefined && result.textLibrary !== files.textLibrary) parseMapping(result.textLibrary);
      if (result.fontLibrary !== undefined && result.fontLibrary !== files.fontLibrary) parseMapping(result.fontLibrary);
      return { ...result, diagnostics: [] };
    }
    if (operation.op === "setItemTexts" || operation.op === "setItemFonts") {
      const { item, type } = findItem(items, operation.item, operation.layer);
      const result = editLocalizedItem(yaml, item, type, files, operation, projectLanguages);
      parseMapping(result.source);
      if (result.textLibrary !== undefined && result.textLibrary !== files.textLibrary) parseMapping(result.textLibrary);
      if (result.fontLibrary !== undefined && result.fontLibrary !== files.fontLibrary) parseMapping(result.fontLibrary);
      return { ...result, diagnostics: [] };
    }
    if (operation.op === "setFaceplateInterface") {
      const { item, name, layer } = findItem(items, operation.item, operation.layer);
      const result = editFaceplateInterface(yaml, item, name, layer, operation);
      parseMapping(result.source);
      return { ...files, source: result.source, faceplateBindings: [result.binding], diagnostics: [] };
    }
    if (operation.op === "setPropertyScript") {
      const { item, type } = findItem(items, operation.item, operation.layer);
      const result = editPropertyScript(yaml, screen, item, type, sourceStem, files.triggerModule, operation);
      parseMapping(result.source);
      return { ...files, ...result, diagnostics: [] };
    }
    const texts = new ObjectText(files.textLibrary, files.source);
    const textProfile = operation.op === "addItem" && (operation.text !== undefined || operation.type === "HmiCheckBoxGroup")
      ? newItemTextProfile(files, projectLanguages, operation.text)
      : undefined;
    const updated = edit(yaml, screen, sourceStem, layers, items, texts, files.eventModule, operation, textProfile, interfaceEvents);
    parseMapping(updated.source);
    if (texts.source !== undefined && texts.source !== files.textLibrary) parseMapping(texts.source);
    return {
      ...files,
      ...updated,
      ...(texts.source === undefined ? {} : { textLibrary: texts.source }),
      ...(textProfile ? { localizedLanguages: textProfile.languages } : {}),
      diagnostics: [],
    };
  } catch (error) {
    if (!(error instanceof StructuralEditError) && !(error instanceof RangeError)) throw error;
    return {
      ...files,
      diagnostics: [{
        severity: "error", screen: screenName,
        ...("item" in operation && { item: operation.item }),
        code: error instanceof StructuralEditError ? error.code : "invalid_screen_file",
        message: error instanceof StructuralEditError ? error.message : "The YAML exceeds safe parser limits.",
        ...(error instanceof StructuralEditError && error.property !== undefined && { property: error.property }),
      }],
    };
  }
}

function edit(
  yaml: StructuralYaml, screen: YAMLMap, sourceStem: string, layers: YAMLMap, all: readonly LocatedItem[],
  texts: ObjectText, eventModule: string | undefined,
  operation: Exclude<ObjectEditOperation,
    { op: "pasteItems" } | DuplicateSeriesOperation | LocalizedItemOperation | SetFaceplateInterfaceOperation | SetPropertyScriptOperation>,
  textProfile?: ControlLanguageProfile,
  interfaceEvents?: InterfaceEventResolver,
): ScreenFiles {
  const output = (source: string): ScreenFiles => ({ source, ...(eventModule === undefined ? {} : { eventModule }) });
  const names = all.map(({ name }) => name);
  if (operation.op === "addItem") {
    requireNewName(operation.name, names);
    const layer = layerAt(layers, operation.layer ?? "Layer_0");
    const newFields = newItemFields(operation, texts, textProfile);
    const items = mapAt(layer, "Items");
    if (layer.flow || items?.flow) {
      if (!items && layer.has("Items")) return reject("unsupported_yaml_layout", "The Items entry is not a mapping.");
      return output(items
        ? appendFlowProperty(yaml, items, operation.name, newFields)
        : appendFlowProperty(yaml, layer, "Items", { [operation.name]: newFields }));
    }
    const text = yaml.generate({ [operation.name]: newFields }, yaml.childIndent(layer, "Items"));
    return output(yaml.patch([yaml.appendTo(layer, "Items", text)]));
  }
  if (operation.op === "createLayer") {
    const name = `Layer_${operation.index}`;
    if (operation.index > 31) return reject("invalid_layer_index", "Use a PC Runtime layer number from 0 to 31.");
    if (layers.has(name)) return reject("duplicate_layer", `${name} already exists.`);
    const text = yaml.generate({ [name]: { ObjectType: "HmiLayerPart" } }, yaml.childIndent(screen, "Layers"));
    const next = layers.items.find(({ key }) => isScalar(key) && /^Layer_\d+$/u.test(String(key.value)) &&
      Number(String(key.value).slice(6)) > operation.index);
    const patch = next ? yaml.insert(yaml.pairSpan(next).start, text) : yaml.appendTo(screen, "Layers", text);
    return output(yaml.patch([patch]));
  }
  if (operation.op === "setLayerVisibility") {
    const layer = layerAt(layers, operation.layer);
    if ((String(layer.get("Visible")).toLowerCase() !== "false") === operation.visible) return output(yaml.source);
    const old = entry(layer, "Visible");
    const node = scalarAt(layer, "Visible");
    if (old && node) {
      const span = yaml.pairSpan(old);
      return output(yaml.patch([{ ...span, text: yaml.replaceScalars(span, [[node, operation.visible]]) }]));
    }
    if (old) return reject("invalid_layer_visibility", "The layer's Visible property is malformed.", "Visible");
    const text = yaml.generate({ Visible: operation.visible }, yaml.indent(layer));
    return output(yaml.patch([yaml.append(layer, text)]));
  }
  if (operation.op === "groupItems") {
    requireNewName(operation.name, names);
    const selection = operation.items.map((name) => findItem(all, name, operation.layer));
    return output(group(yaml, screen, eventModule, selection, operation.name));
  }
  const location = findItem(all, operation.item, operation.layer, operation.op === "setEvent");
  const children = location.type === "HmiGroup" ? descendants(all, location) : [];
  requireEditableChildren(children);
  if (operation.op === "moveItemBy" || operation.op === "resizeItem" || operation.op === "setItemPoints") {
    return output(editItemGeometry(yaml, location.item, location.type, operation));
  }
  if (operation.op === "setTypedProperty") {
    return output(editTypedProperty(yaml, location.item, location.type, operation));
  }
  if (operation.op === "setItemBinding") {
    return output(editItemBinding(yaml, screen, location.item, location.type, operation));
  }
  const itemNames = [location.name, ...children.map(({ name }) => name)];
  switch (operation.op) {
    case "renameItem": {
      if (operation.name === location.name) return output(yaml.source);
      requireNewName(operation.name, all.filter((item) => item !== location).map(({ name }) => name));
      requireUnreferenced(screen, [location.name], eventModule);
      const span = yaml.pairSpan(location.pair);
      return output(yaml.patch([{ ...span, text: yaml.replaceScalars(span, [[location.key, operation.name]]) }]));
    }
    case "deleteItem":
      requireUnreferenced(screen, itemNames, eventModule, location.item);
      return output(yaml.patch([deletePatch(yaml, location)]));
    case "copyItem": {
      requireNewName(operation.name, names);
      requireUnreferenced(location.item, itemNames, eventModule);
      const updates: [Scalar, string][] = [[location.key, operation.name]];
      names.push(operation.name);
      for (const child of children) {
        const name = `${operation.name}_${child.name}`;
        requireNewName(name, names);
        names.push(name);
        updates.push([child.key, name]);
      }
      updates.push(...texts.copyReferences(location.item));
      const copied = yaml.replaceScalars(yaml.pairSpan(location.pair), updates);
      return output(yaml.patch([yaml.insert(yaml.pairSpan(location.pair).end, copied)]));
    }
    case "orderItem": {
      const siblings = location.items.items;
      const old = siblings.indexOf(location.pair);
      if (operation.index >= siblings.length) return reject("invalid_item_order", "Select an index within this item's siblings.");
      if (operation.index === old) return output(yaml.source);
      const order = siblings.slice();
      order.splice(old, 1);
      order.splice(operation.index, 0, location.pair);
      return output(yaml.patch(order.flatMap((pair, index) => pair === siblings[index] ? [] : [{
        ...yaml.pairSpan(siblings[index]!), text: yaml.pairText(pair),
      }])));
    }
    case "moveItemToLayer": {
      if (location.groupDepth) return reject("grouped_item", "Ungroup an item before moving it to another layer.");
      if (operation.toLayer === location.layer) return output(yaml.source);
      requireUnreferenced(screen, itemNames, eventModule);
      const layer = layerAt(layers, operation.toLayer);
      const text = yaml.shift(yaml.pairText(location.pair), yaml.childIndent(layer, "Items") - contentIndent(yaml, location));
      return output(yaml.patch([deletePatch(yaml, location), yaml.appendTo(layer, "Items", text)]));
    }
    case "ungroupItem": {
      if (location.type !== "HmiGroup" || location.groupDepth || !children.length) {
        return reject("invalid_group", "Select a nonempty top-level group.");
      }
      requireUnreferenced(screen, itemNames, eventModule);
      requireUnrotated(location);
      const supported = new Set([
        "ObjectType", "Items", "Left", "Top", "Width", "Height",
        "RotationAngle", "RotationCenterPlacement", "RotationCenterX", "RotationCenterY",
      ]);
      if (String(location.item.get("Visible")).toLowerCase() === "true") supported.add("Visible");
      if (location.item.items.some(({ key }) => !isScalar(key) || !supported.has(String(key.value)))) {
        return reject("unsupported_group_transform", "The group has properties or dynamizations that ungrouping would discard.");
      }
      const x = location.item.has("Left") ? numericValue(location.item, "Left") : 0;
      const y = location.item.has("Top") ? numericValue(location.item, "Top") : 0;
      if (x === undefined || y === undefined) return reject("invalid_geometry", "The group has an invalid position.");
      const content = translatedEntries(yaml, children, x, y);
      const text = yaml.shift(content, contentIndent(yaml, location) - contentIndent(yaml, children[0]!));
      return output(yaml.patch([{ ...yaml.pairSpan(location.pair), text }]));
    }
    case "setEvent":
      return writeItemEvent(yaml, screen, sourceStem, location.item, location.name, eventModule, operation.event, operation.action,
        interfaceEvents);
  }
}

function pasteItems(
  files: ScreenFiles,
  yaml: StructuralYaml,
  target: YAMLMap,
  all: readonly LocatedItem[],
  clipboard: ItemClipboard,
): ScreenFiles & { pastedTags: ClipboardTagReference[] } {
  const source = mapAt(parseMapping(clipboard.source), "Screens");
  const screen = source && mapAt(source, clipboard.screen);
  const layers = screen && mapAt(screen, "Layers");
  if (!screen || screen.get("ObjectType") !== "HmiScreen" || !layers) {
    return reject("invalid_clipboard_screen", "The clipboard does not contain the named source screen.");
  }
  const original = new StructuralYaml(clipboard.source);
  const candidates = indexLayers(layers);
  const references = new ClipboardReferences(files, clipboard);
  const occupied = new Set(all.map(({ name }) => nameKey(name)));
  const selected = clipboard.items.map(({ item, layer }) => findItem(candidates, item, layer));
  if (new Set(selected.map(({ item }) => item)).size !== selected.length) {
    return reject("duplicate_clipboard_item", "Select an item only once.");
  }
  const pasteIndent = yaml.childIndent(target, "Items");
  const blocks = selected.map((location) => {
    if (location.groupDepth) {
      return reject("grouped_clipboard_item", "Copy the group or ungroup the item before copying it.");
    }
    const children = location.type === "HmiGroup" ? descendants(candidates, location) : [];
    requireEditableChildren(children);
    const pastedName = freshClipboardName(location.name + "_Copy", occupied);
    const updates: [Scalar, string][] = [[location.key, pastedName]];
    const owners = new Map([[location.item, pastedName]]);
    for (const child of children) {
      const name = freshClipboardName(`${pastedName}_${child.name}`, occupied);
      updates.push([child.key, name]);
      owners.set(child.item, name);
    }
    updates.push(...references.rebase(location.item, owners));
    const copied = original.replaceScalars(original.pairSpan(location.pair), updates);
    return yaml.shift(copied.replace(/\r?\n/gu, yaml.newline), pasteIndent - original.indent(location.items));
  });
  return {
    ...files,
    source: yaml.patch([yaml.appendTo(target, "Items", blocks.map((block) => yaml.terminated(block)).join(""))]),
    pastedTags: references.pastedTags,
    ...(references.textLibrary === undefined ? {} : { textLibrary: references.textLibrary }),
    ...(references.fontLibrary === undefined ? {} : { fontLibrary: references.fontLibrary }),
  };
}

function freshClipboardName(primary: string, occupied: Set<string>): string {
  const problem = validateTiaName(primary);
  if (problem) return reject("invalid_tia_name", problem);
  let suffix = 2;
  let candidate = primary;
  while (occupied.has(nameKey(candidate))) candidate = `${primary}${suffix++}`;
  occupied.add(nameKey(candidate));
  return candidate;
}

function translatedEntries(yaml: StructuralYaml, selection: readonly LocatedItem[], x: number, y: number): string {
  let end: number | undefined;
  return selection.map((location) => {
    requireUnrotated(location);
    const span = yaml.pairSpan(location.pair);
    const prefix = end === undefined ? "" : yaml.source.slice(end, span.start);
    end = span.end;
    return prefix + translated(yaml, location, x, y);
  }).join("");
}

function group(yaml: StructuralYaml, screen: YAMLMap, eventModule: string | undefined, selection: LocatedItem[], name: string): string {
  const first = selection[0]!;
  if (selection.some((location) =>
    location.groupDepth || location.items !== first.items || ["HmiGroup", "HmiScreenWindow"].includes(location.type) ||
    getItemDescription(location.type)?.group !== "base")) {
    return reject("unsupported_group_items", "Select supported basic objects from the same layer. Groups cannot be nested.");
  }
  const siblings = first.items.items;
  selection.sort((a, b) => siblings.indexOf(a.pair) - siblings.indexOf(b.pair));
  const start = siblings.indexOf(selection[0]!.pair);
  const end = siblings.indexOf(selection.at(-1)!.pair);
  if (end - start + 1 !== selection.length) {
    return reject("noncontiguous_group_items", "Order the selected items next to each other before grouping to preserve stacking.");
  }
  requireUnreferenced(screen, selection.map(({ name: itemName }) => itemName), eventModule);
  const geometry = selection.map((location) => {
    const mapping = parseDocument(yaml.pairText(location.pair), { schema: "failsafe" });
    const item = isMap(mapping.contents) ? mapAt(mapping.contents, location.name) : undefined;
    const bounds = item && localGeometry(item, location.type);
    if (!bounds) return reject("invalid_geometry", `${location.name} has no usable geometry.`);
    return bounds;
  });
  const Left = Math.floor(Math.min(...geometry.map(({ x }) => x)));
  const Top = Math.floor(Math.min(...geometry.map(({ y }) => y)));
  const Width = Math.ceil(Math.max(...geometry.map(({ x, width }) => x + width))) - Left;
  const Height = Math.ceil(Math.max(...geometry.map(({ y, height }) => y + height))) - Top;
  if (Math.max(Math.abs(Left), Math.abs(Top), Width, Height) > 2147483647) {
    return reject("invalid_geometry", "The grouped bounds exceed the supported coordinate range.");
  }
  const indent = contentIndent(yaml, first);
  const fields = yaml.generate({ [name]: { ObjectType: "HmiGroup", Left, Top, Width, Height } }, indent);
  const text = fields + " ".repeat(indent + 2) + "Items:" + yaml.newline +
    yaml.shift(translatedEntries(yaml, selection, -Left, -Top), 4);
  return yaml.patch([{
    start: yaml.pairSpan(selection[0]!.pair).start, end: yaml.pairSpan(selection.at(-1)!.pair).end, text,
  }]);
}
