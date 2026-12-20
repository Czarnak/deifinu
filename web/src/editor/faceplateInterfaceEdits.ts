import { isMap, isScalar, type Scalar, type YAMLMap } from "yaml";
import { flowPropertyPatches } from "./flowYaml";
import { validateTiaName } from "./importDiagnostics";
import type { EditValue } from "./sourcePatches";
import { mapAt, reject, scalarAt, type Span, type StructuralYaml } from "./structuralYaml";
import { normalizeVciColor } from "./typedProperties";

type SimpleFaceplateType = "Bool" | "Color" | "Int";
export type FaceplateAssignment =
  | { kind: "tag" | "structureTag"; tag: string }
  | { kind: "simple"; dataType: SimpleFaceplateType; value: EditValue; tag?: string };

export interface SetFaceplateInterfaceOperation {
  op: "setFaceplateInterface";
  item: string;
  layer?: string;
  interfaceName: string;
  assignment: FaceplateAssignment;
}

export interface FaceplateInterfaceBinding {
  item: string;
  layer: string;
  faceplateType: string;
  interfaceName: string;
  bindingKind: FaceplateAssignment["kind"];
  tag?: string;
  dataType?: SimpleFaceplateType;
}

const propertiesKey = ".CustomProperties";
const collectionType = "HmiFaceplateInterfacePropertyCollection";
const simpleType = "HmiFaceplateSimpleProperty";
const dynamicType = "HmiTagDynamic";

type Patch = Span & { text: string };

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function tagName(value: unknown): value is string {
  return typeof value === "string" && value.trim() === value && value.length > 0 && !/\p{Cc}/u.test(value);
}

function simpleValue(dataType: unknown, value: unknown): EditValue | undefined {
  switch (dataType) {
    case "Bool": return typeof value === "boolean" ? value : undefined;
    case "Int": return typeof value === "number" && Number.isInteger(value) && value >= -32768 && value <= 32767
      ? value : undefined;
    case "Color": return normalizeVciColor(value);
    default: return undefined;
  }
}

export function isFaceplateInterfaceOperation(
  operation: Record<string, unknown>,
): operation is SetFaceplateInterfaceOperation & Record<string, unknown> {
  const { item, layer, interfaceName, assignment } = operation;
  if (operation.op !== "setFaceplateInterface" || typeof item !== "string" || !item.trim()
    || (layer !== undefined && (typeof layer !== "string" || !layer.trim()))
    || typeof interfaceName !== "string" || validateTiaName(interfaceName) || !isRecord(assignment)) return false;
  switch (assignment.kind) {
    case "tag":
    case "structureTag": return tagName(assignment.tag);
    case "simple":
      return simpleValue(assignment.dataType, assignment.value) !== undefined
        && (assignment.tag === undefined || (assignment.dataType !== "Color" && tagName(assignment.tag)));
    default: return false;
  }
}

function mapValue(
  parent: YAMLMap, key: string, type: string, allowMissingType = false,
): YAMLMap | undefined {
  if (!parent.has(key)) return undefined;
  const value = mapAt(parent, key);
  const objectType = value?.get("ObjectType");
  if (!value || (objectType !== type && !(allowMissingType && objectType === undefined))) {
    return reject("unsupported_faceplate_interface", `The existing ${key} assignment does not use a supported VCI layout.`, key);
  }
  return value;
}

function changedScalar(yaml: StructuralYaml, scalar: Scalar | undefined, value: EditValue, label: string): Patch {
  if (!scalar?.range) return reject("unsupported_faceplate_interface", `The existing ${label} is not an editable scalar.`, label);
  const [start, end] = scalar.range;
  return { start, end, text: yaml.replaceScalars({ start, end }, [[scalar, value]]) };
}

function append(yaml: StructuralYaml, target: YAMLMap, fields: Readonly<Record<string, EditValue | object>>): Patch[] {
  return target.flow ? flowPropertyPatches(yaml, target, fields)
    : [yaml.append(target, yaml.generate(fields, yaml.indent(target)))];
}

function dynamicTag(name: string, tag: string) {
  return {
    ObjectType: dynamicType, Tag: tag, Indirect: false, Direction: "toTag", Property: name,
  };
}

function simplePatches(
  yaml: StructuralYaml, property: YAMLMap, name: string, dataType: SimpleFaceplateType, value: EditValue,
  tag?: string,
): Patch[] {
  if (property.get("DataType") !== dataType) {
    return reject("faceplate_interface_type_mismatch", `${name} has a different captured data type.`, name);
  }
  const fallback = scalarAt(property, "Value");
  const prior = fallback?.value;
  const preserved = dataType === "Color" && simpleValue(dataType, prior) === value
    && (typeof prior === "string" || typeof prior === "number") ? prior : value;
  const patches = [changedScalar(yaml, fallback, preserved, name)];
  if (tag === undefined) return patches;
  if (!property.has("Dynamics")) return [...patches, ...append(yaml, property, { Dynamics: { [name]: dynamicTag(name, tag) } })];

  const dynamics = mapAt(property, "Dynamics");
  if (!dynamics) return reject("unsupported_faceplate_interface", `${name} has an unsupported Dynamics layout.`, name);
  const bindings = dynamics.items.filter(({ key, value }) =>
    (isScalar(key) && key.value === name) || (isMap(value) && value.get("Property") === name));
  if (!bindings.length) return [...patches, ...append(yaml, dynamics, { [name]: dynamicTag(name, tag) })];
  const previous = bindings.length === 1 ? bindings[0]?.value : undefined;
  if (!isMap(previous) || previous.get("ObjectType") !== dynamicType
    || String(previous.get("Indirect")).toLowerCase() === "true"
    || (previous.has("Property") && previous.get("Property") !== name)) {
    return reject("unsupported_faceplate_interface", `${name} already has a script, indirect binding or ambiguous assignment.`, name);
  }
  return [...patches, changedScalar(yaml, scalarAt(previous, "Tag"), tag, name)];
}

export function editFaceplateInterface(
  yaml: StructuralYaml, item: YAMLMap, itemName: string, layer: string, operation: SetFaceplateInterfaceOperation,
): { source: string; binding: FaceplateInterfaceBinding } {
  const faceplateType = item.get("ContainedType");
  if (item.get("ObjectType") !== "HmiFaceplateContainer" || typeof faceplateType !== "string" || !faceplateType.trim()) {
    return reject("invalid_faceplate_container", "Select a faceplate container with an existing compiled type.");
  }
  const { interfaceName, assignment } = operation;
  const key = `.${interfaceName}`;
  const collection = mapValue(item, propertiesKey, collectionType, true);
  if (collection?.items.some(({ key: candidate }) => isScalar(candidate) && typeof candidate.value === "string"
    && candidate.value !== key && candidate.value.toLowerCase() === key.toLowerCase())) {
    return reject("faceplate_interface_name_mismatch", "Use the captured spelling of this faceplate interface member.", interfaceName);
  }
  const propertyType = assignment.kind === "simple" ? simpleType :
    assignment.kind === "tag" ? "HmiFaceplateTagProperty" : "HmiFaceplateStructureTagProperty";
  const existing = collection && mapValue(collection, key, propertyType);
  const binding: FaceplateInterfaceBinding = {
    item: itemName, layer, faceplateType, interfaceName, bindingKind: assignment.kind,
    ...(assignment.tag === undefined ? {} : { tag: assignment.tag }),
    ...(assignment.kind === "simple" ? { dataType: assignment.dataType } : {}),
  };
  if (assignment.kind !== "simple") {
    const patches = existing
      ? [changedScalar(yaml, scalarAt(existing, "Tag"), assignment.tag, interfaceName)]
      : appendMember(yaml, item, collection, key, { ObjectType: propertyType, Tag: assignment.tag });
    return { source: yaml.patch(patches), binding };
  }
  const value = simpleValue(assignment.dataType, assignment.value);
  if (value === undefined) return reject("invalid_faceplate_value", `The fallback for ${interfaceName} does not match its data type.`, interfaceName);
  const patches = existing
    ? simplePatches(yaml, existing, interfaceName, assignment.dataType, value, assignment.tag)
    : appendMember(yaml, item, collection, key, {
      ObjectType: propertyType, Value: value, DataType: assignment.dataType,
      ...(assignment.tag === undefined ? {} : { Dynamics: { [interfaceName]: dynamicTag(interfaceName, assignment.tag) } }),
    });
  return { source: yaml.patch(patches), binding };
}

function appendMember(
  yaml: StructuralYaml, item: YAMLMap, collection: YAMLMap | undefined, key: string, assignment: object,
): Patch[] {
  if (!collection) return append(yaml, item, { [propertiesKey]: { ObjectType: collectionType, [key]: assignment } });
  if (collection.items.length === 0) return append(yaml, collection, { ObjectType: collectionType, [key]: assignment });
  if (collection.get("ObjectType") !== collectionType) return reject("unsupported_faceplate_interface",
    "Add new members to a captured faceplate interface property collection.", propertiesKey);
  return append(yaml, collection, { [key]: assignment });
}
