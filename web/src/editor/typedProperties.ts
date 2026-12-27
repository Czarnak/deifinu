import { isMap, isScalar, type YAMLMap } from "yaml";
import { parseColor, record } from "../render/normalize/values";
import { getItemDescription, type ItemProperty } from "./catalogue";
import { checkboxSelection, hasNumericControlValue, numericControlValue } from "./controlParts";
import { appendFlowProperty } from "./flowYaml";
import { validResourceReference } from "./importDiagnostics";
import { isGeometryInteger } from "./itemGeometryEdits";
import { SourcePatches, type EditValue } from "./sourcePatches";
import { mapAt, reject, scalarAt, type StructuralYaml } from "./structuralYaml";

export interface SetTypedPropertyOperation {
  op: "setTypedProperty";
  item: string;
  layer?: string;
  path: readonly string[];
  value: EditValue;
}

const editableKinds = new Set<ItemProperty["kind"]>(["integer", "number", "boolean", "color", "choice", "flags", "text", "value"]);
const libraryTextProperties = new Set(["Text", "AlternateText"]);
const graphicProperties = new Set(["Graphic", "AlternateGraphic"]);
const radiusProperties = new Set(["Radius", "RadiusX", "RadiusY"]);
const dimensionProperties = new Set(["Width", "Height"]);
const pointTypes = new Set(["HmiLine", "HmiPolyline", "HmiPolygon"]);
const contentType = "HmiContentPart";

export function isGraphicPropertyPath(path: readonly string[]): boolean {
  return path.length === 1 && graphicProperties.has(path[0]!);
}

export function isScreenPropertyPath(path: readonly string[]): boolean {
  return path.length === 1 && path[0] === "Screen";
}

export function isFaceplateTypePropertyPath(path: readonly string[]): boolean {
  return path.length === 1 && path[0] === "ContainedType";
}

export function isTypedPropertyEditable(property: ItemProperty): boolean {
  return property.kind === "reference"
    ? isGraphicPropertyPath(property.vciPath)
      || isScreenPropertyPath(property.vciPath)
      || isFaceplateTypePropertyPath(property.vciPath)
    : editableKinds.has(property.kind) && !libraryTextProperties.has(property.name);
}

function dynamizedProperties(path: readonly string[]): Set<string> {
  return new Set([...path, ...path.map((_, index) => path.slice(0, index + 1).join("."))]);
}

/** Match both keyed dynamics and dynamics that name their target property explicitly. */
export function isTypedPropertyDynamic(raw: Readonly<Record<string, unknown>>, path: readonly string[]): boolean {
  const targets = dynamizedProperties(path);
  let owner: Readonly<Record<string, unknown>> | undefined = raw;
  for (const part of path) {
    if (!owner) break;
    const dynamics = record(owner.Dynamics);
    if (dynamics && Object.entries(dynamics).some(([key, dynamic]) => {
      const property = record(dynamic)?.Property;
      return targets.has(key) || (typeof property === "string" && targets.has(property));
    })) return true;
    owner = record(owner[part]);
  }
  return false;
}

export function requireStaticProperty(item: YAMLMap, path: readonly string[], label: string): void {
  const targets = dynamizedProperties(path);
  let owner: YAMLMap | undefined = item;
  for (const part of path) {
    if (!owner) break;
    const dynamics = mapAt(owner, "Dynamics");
    if (dynamics?.items.some(({ key, value }) => {
      const property = isMap(value) ? value.get("Property") : undefined;
      return (isScalar(key) && typeof key.value === "string" && targets.has(key.value)) ||
        (typeof property === "string" && targets.has(property));
    })) {
      reject("dynamic_property", `${label} has a dynamic binding. Edit the binding to change its runtime value.`, label);
    }
    owner = mapAt(owner, part);
  }
}

function measuredNumber(type: string, property: ItemProperty, value: EditValue): value is number {
  if (typeof value !== "number" || !Number.isFinite(value)) return false;
  if (property.kind === "integer" && !isGeometryInteger(value)) return false;
  if (property.range?.minimum != null && value < property.range.minimum) return false;
  if (property.range?.maximum != null && value > property.range.maximum) return false;
  if (radiusProperties.has(property.name)) return value > 0;
  if (dimensionProperties.has(property.name)) return value >= (pointTypes.has(type) ? 0 : 1);
  return true;
}

export function normalizeTypedFlags(choices: readonly string[], value: EditValue): string | undefined {
  if (typeof value !== "string") return undefined;
  const members = value.split(",").map((part) => part.trim());
  const selected = new Set(members);
  if (selected.size !== members.length || !members.every((part) => choices.includes(part)) ||
      (selected.has("None") && selected.size !== 1)) return undefined;
  return choices.filter((part) => selected.has(part)).join(", ");
}

export function normalizeVciColor(value: unknown): string | undefined {
  const parsed = parseColor(value);
  return parsed ? "0x" + ((parsed.slice(7) || "ff") + parsed.slice(1, 7)).toUpperCase() : undefined;
}

function normalizedValue(type: string, property: ItemProperty, value: EditValue, before: unknown): EditValue | undefined {
  if (property.name === "ProcessValue" && hasNumericControlValue(type)) return numericControlValue(value);
  switch (property.kind) {
    case "integer":
    case "number": return measuredNumber(type, property, value) ? value : undefined;
    case "boolean": return typeof value === "boolean" ? value : undefined;
    case "choice":
      return typeof value === "string" && property.choices?.values.includes(value) ? value : undefined;
    case "flags": return normalizeTypedFlags(property.choices?.values ?? [], value);
    case "color": {
      const color = normalizeVciColor(value);
      if (!color) return undefined;
      if ((typeof before === "number" || typeof before === "string") && normalizeVciColor(before) === color) return before;
      return color;
    }
    case "reference": return typeof value === "string" && validResourceReference(property.name, value) ? value : undefined;
    case "text": return typeof value === "string" ? value : undefined;
    case "value": return typeof value !== "number" || Number.isFinite(value) ? value : undefined;
    default: return undefined;
  }
}

function appendProperty(yaml: StructuralYaml, map: YAMLMap, key: string, value: EditValue | object): string {
  if (map.flow) return appendFlowProperty(yaml, map, key, value);
  return yaml.patch([yaml.append(map, yaml.generate({ [key]: value }, yaml.indent(map)))]);
}

export function editTypedProperty(
  yaml: StructuralYaml, item: YAMLMap, type: string, { path, value }: SetTypedPropertyOperation,
): string {
  const label = path.join(".");
  const choice = type === "HmiCheckBoxGroup" && path.length === 3 && path[0] === "SelectionItems" && path[2] === "IsSelected"
    ? path[1] : undefined;
  const property: ItemProperty | undefined = choice !== undefined
    ? { name: "IsSelected", kind: "boolean", vciPath: path, choices: null, range: null, default: null }
    : getItemDescription(type)?.properties.find(({ vciPath }) =>
      vciPath.length === path.length && vciPath.every((part, index) => part === path[index]));
  if (!property || !isTypedPropertyEditable(property)) {
    return reject("unsupported_typed_property", `${label} is not an editable catalogue property on ${type}.`, label);
  }
  requireStaticProperty(item, path, label);
  const key = path.at(-1)!;
  const nested = path.length === 2 && path[0] === "Content";
  if (!nested && choice === undefined && path.length !== 1) {
    return reject("unsupported_typed_property", `${label} has an unsupported structure.`, label);
  }
  const owner = choice !== undefined ? checkboxSelection(item, choice) : nested ? mapAt(item, "Content") : item;
  if (nested && item.has("Content") && owner?.get("ObjectType") !== contentType) {
    return reject("invalid_property_structure", "Content does not contain a valid HmiContentPart mapping.", label);
  }
  const original = owner ? scalarAt(owner, key) : undefined;
  if (owner?.has(key) && !original) {
    return reject("invalid_property_structure", `${label} does not contain a scalar value in the export.`, label);
  }
  const next = normalizedValue(type, property, value, original?.value);
  if (next === undefined) {
    return reject("invalid_typed_property", `${label} does not accept that ${property.kind} value.`, label);
  }
  if (!owner) return appendProperty(yaml, item, "Content", { ObjectType: contentType, [key]: next });
  if (!original) return appendProperty(yaml, owner, key, next);

  const patches = new SourcePatches(yaml.source);
  if (!patches.replace(original, next)) {
    return reject("property_not_editable", `${label} uses a YAML form that cannot be edited in place.`, label);
  }
  return patches.finish();
}
