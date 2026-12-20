import equal from "fast-deep-equal";
import { isMap, isScalar, stringify, visit, type YAMLMap } from "yaml";
import { record } from "../render/normalize/values";
import { getItemDescription } from "./catalogue";
import { flowPropertyPatches } from "./flowYaml";
import { validResourceReference } from "./importDiagnostics";
import { isGeometryInteger } from "./itemGeometryEdits";
import type { EditValue } from "./sourcePatches";
import { mapAt, reject, scalarAt, type Span, type StructuralYaml } from "./structuralYaml";
import { normalizeVciColor } from "./typedProperties";

type BoundValue = string | boolean;
type RangeRow = { from: number; to: number; value: string };
type BindingKind = "tag" | "range" | "bit" | "graphicList" | "textList";

export type ItemBinding = { tag: string } & (
  | { kind: "tag" }
  | { kind: "range"; inputType: "DInt" | "LReal"; rows: readonly RangeRow[]; fallback: string }
  | { kind: "bit"; bit: number; off: BoundValue; on: BoundValue; fallback: BoundValue }
  | { kind: "graphicList"; list: string }
  | { kind: "textList"; list: string }
);

export interface SetItemBindingOperation {
  op: "setItemBinding";
  item: string;
  layer?: string;
  property: string;
  binding: ItemBinding;
}

type Fields = Record<string, EditValue | object>;
type Patch = Span & { text: string };
const directType = "HmiTagDynamic";
const listType = "HmiResourceListDynamic";
const converterType = "HmiValueConverter";

export function bindingModes(type: string, property: string): readonly BindingKind[] {
  const known = getItemDescription(type)?.properties.find(({ vciPath }) => vciPath.length === 1 && vciPath[0] === property);
  if (!known) return [];
  if (type === "HmiGraphicView" && property === "Graphic") return ["graphicList"];
  if (type === "HmiSymbolicIOField" && property === "ProcessValue") return ["tag", "textList"];
  if (type === "HmiIOField" && property === "ProcessValue") return ["tag"];
  if (type === "HmiToggleSwitch" && property === "IsAlternateState") return ["tag"];
  if (known.kind === "boolean" && (property === "Visible" || property === "Enabled")) return ["tag", "bit"];
  if (known.kind === "color") return ["range", "bit"];
  return [];
}

function isBoundValue(value: unknown): value is BoundValue {
  return typeof value === "string" || typeof value === "boolean";
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

export function isItemBinding(value: unknown): value is ItemBinding {
  const binding = record(value);
  if (!binding || typeof binding.tag !== "string" || !binding.tag.trim() || /[\p{Cc}]/u.test(binding.tag)) return false;
  switch (binding.kind) {
    case "tag": return true;
    case "range":
      return (binding.inputType === "DInt" || binding.inputType === "LReal") && typeof binding.fallback === "string" &&
        Array.isArray(binding.rows) && binding.rows.length > 0 && binding.rows.every((raw: unknown) => {
          const row = record(raw);
          return row && isFiniteNumber(row.from) && isFiniteNumber(row.to) && typeof row.value === "string";
        });
    case "bit":
      return isGeometryInteger(binding.bit) && binding.bit >= 0 && binding.bit <= 63 &&
        isBoundValue(binding.off) && isBoundValue(binding.on) && isBoundValue(binding.fallback);
    case "graphicList":
    case "textList": return validResourceReference("ResourceList", binding.list);
    default: return false;
  }
}

function outputValue(value: BoundValue, boolean: boolean, property: string): BoundValue {
  if (boolean && typeof value === "boolean") return value;
  if (!boolean) {
    const color = normalizeVciColor(value);
    if (color) return color;
  }
  return reject("invalid_binding_output", boolean ? "Supply boolean outputs and a boolean fallback."
    : "Supply valid colors for the outputs and fallback.", property);
}

function colorEntry(value: BoundValue, fallback: BoundValue): Fields {
  return { "Value AS Color": value, Flashing: false, "AlternateValue AS Color": fallback, Rate: "Medium" };
}

function converterFor(binding: ItemBinding, property: string): { definition: Fields; fallback?: BoundValue } | undefined {
  if (binding.kind === "graphicList") return undefined;
  if (binding.kind === "range") {
    const fallback = outputValue(binding.fallback, false, property);
    const ordered = [...binding.rows].sort((left, right) => left.from - right.from);
    for (const [index, { from, to }] of ordered.entries()) {
      if (from > to || (binding.inputType === "DInt" && (!isGeometryInteger(from) || !isGeometryInteger(to)))) {
        return reject("invalid_binding_range", "Supply ordered finite bounds using the selected input type.", property);
      }
      const previous = ordered[index - 1];
      if (previous && from <= previous.to) {
        return reject("overlapping_binding_ranges", "Range converter rows must not overlap, including their endpoints.", property);
      }
    }
    const entries = binding.rows.map(({ from, to, value }, index) => {
      return [`Entry_${index}`, {
        ObjectType: "HmiRangeValueConverterEntry", RangeType: "Range",
        [`From AS ${binding.inputType}`]: from, [`To AS ${binding.inputType}`]: to,
        ...colorEntry(outputValue(value, false, property), fallback),
      }] as const;
    });
    return {
      fallback, definition: {
        ObjectType: converterType, ConditionType: "Range", "Default AS Color": fallback,
        Entries: Object.fromEntries(entries),
      },
    };
  }
  if (binding.kind === "bit") {
    const boolean = property === "Visible" || property === "Enabled";
    const fallback = outputValue(binding.fallback, boolean, property);
    const entryForBit = (bitValue: 0 | 1, raw: BoundValue): Fields => {
      const value = outputValue(raw, boolean, property);
      return {
        ObjectType: "HmiBitValueConverterEntry", ConditionPattern: `b${bitValue}${"X".repeat(binding.bit)}`,
        ...(boolean ? { "Value AS Bool": value } : colorEntry(value, fallback)),
      };
    };
    return {
      fallback, definition: {
        ObjectType: converterType, ConditionType: "SingleBit",
        [boolean ? "Default AS Bool" : "Default AS Color"]: fallback,
        Entries: { Entry_0: entryForBit(0, binding.off), Entry_1: entryForBit(1, binding.on) },
      },
    };
  }
  // Fresh TIA exports reference an explicit converter even for direct bindings.
  return { definition: { ObjectType: converterType, ConditionType: "Undefined" } };
}

function bindingMap(parent: YAMLMap, key: string, property: string): YAMLMap | undefined {
  const mapping = mapAt(parent, key);
  if (!mapping && parent.has(key)) reject("invalid_binding_structure", `${key} is not a mapping in the source.`, property);
  return mapping;
}

function findDynamic(dynamics: YAMLMap | undefined, property: string, expectedType: string): YAMLMap | undefined {
  const matches = dynamics?.items.filter(({ key, value }) =>
    (isScalar(key) && key.value === property) || (isMap(value) && value.get("Property") === property)) ?? [];
  if (!matches.length) return undefined;
  if (matches.length > 1) reject("ambiguous_binding", "Several dynamics target this property.", property);
  const node = matches[0]?.value;
  if (!isMap(node) || node.get("ObjectType") !== expectedType ||
      (node.has("Property") && node.get("Property") !== property)) {
    return reject("unsupported_binding", "This property has a dynamization that cannot be changed here.", property);
  }
  const indirect = node.get("Indirect");
  if (expectedType === directType && indirect !== undefined && indirect !== false && indirect !== "False" && indirect !== "false") {
    return reject("unsupported_binding", "This binding uses indirect tag addressing.", property);
  }
  return node;
}

function converterName(screen: YAMLMap, converters: YAMLMap | undefined): string {
  const inUse = new Set<string>();
  for (const { key } of converters?.items ?? []) {
    if (isScalar(key) && typeof key.value === "string") inUse.add(key.value.toLowerCase());
  }
  // Avoid turning any unrelated missing converter reference into a reference to this new entry.
  visit(screen, {
    Pair(_key, pair) {
      if (isScalar(pair.key) && pair.key.value === "ValueConverter" && isScalar(pair.value) && typeof pair.value.value === "string") {
        inUse.add(pair.value.value.toLowerCase());
      }
    },
  });
  let ordinal = 0;
  let name = "ValueConverter";
  while (inUse.has(name.toLowerCase())) name = `ValueConverter_${++ordinal}`;
  return name;
}

export function editItemBinding(
  yaml: StructuralYaml, screen: YAMLMap, item: YAMLMap, itemType: string, { property, binding }: SetItemBindingOperation,
): string {
  if (!isItemBinding(binding) || !bindingModes(itemType, property).includes(binding.kind)) {
    return reject("unsupported_binding", `This binding is unavailable for ${itemType}.${property}.`, property);
  }
  const renderedType = binding.kind === "graphicList" ? listType : directType;
  const dynamics = bindingMap(item, "Dynamics", property);
  const current = findDynamic(dynamics, property, renderedType);
  const converter = converterFor(binding, property);
  const patches: Patch[] = [];
  const added = new Map<YAMLMap, Fields>();

  function add(owner: YAMLMap, key: string, value: EditValue | object): void {
    const fields = added.get(owner) ?? {};
    fields[key] = value;
    added.set(owner, fields);
  }

  function write(owner: YAMLMap, key: string, value: EditValue): void {
    const node = scalarAt(owner, key);
    if (!node) {
      if (owner.has(key)) reject("invalid_binding_structure", `${key} is not a scalar in the source.`, property);
      add(owner, key, value);
      return;
    }
    if (!node.range) return reject("unsupported_yaml_layout", `${key} does not have an editable YAML range.`, property);
    const [start, end] = node.range;
    const span = { start, end };
    patches.push({ ...span, text: yaml.replaceScalars(span, [[node, value]]) });
  }

  let reference: string | undefined;
  if (converter) {
    const converters = bindingMap(screen, "ValueConverters", property);
    const previousReference = current?.get("ValueConverter");
    const previous = typeof previousReference === "string" && converters ? mapAt(converters, previousReference) : undefined;
    if (typeof previousReference === "string" && previous && current?.get("Tag") === binding.tag &&
        equal(previous.toJSON(), converter.definition)) {
      reference = previousReference;
    } else {
      reference = converterName(screen, converters);
      if (converters) add(converters, reference, converter.definition);
      else add(screen, "ValueConverters", { [reference]: converter.definition });
    }
    if (converter.fallback !== undefined) write(item, property, converter.fallback);
  }
  if (binding.kind === "textList") write(item, "ResourceList", binding.list);

  const fields: Record<string, EditValue> = { ObjectType: renderedType, Tag: binding.tag, Property: property };
  if (binding.kind === "graphicList") fields.ResourceList = binding.list;
  else {
    const direction = current?.get("Direction");
    if (direction !== undefined && direction !== "toTag" && direction !== "fromTag" && direction !== "biDirectional") {
      return reject("unsupported_binding", "The binding has an unsupported direction.", property);
    }
    fields.Indirect = false;
    fields.Direction = direction ?? (property === "ProcessValue" || property === "IsAlternateState" ? "biDirectional" : "toTag");
    if (reference !== undefined) fields.ValueConverter = reference;
  }
  if (current) for (const [key, value] of Object.entries(fields)) write(current, key, value);
  else if (dynamics) add(dynamics, property, fields);
  else add(item, "Dynamics", { [property]: fields });

  // At a shared block end, apply outer insertions first so deeper fields precede the outer ones.
  for (const [owner, fields] of [...added].sort(([left], [right]) => (left.range?.[0] ?? 0) - (right.range?.[0] ?? 0))) {
    if (owner.flow) patches.push(...flowPropertyPatches(yaml, owner, fields));
    else {
      const block = stringify(fields, { indentSeq: false, lineWidth: 0, trueStr: "True", falseStr: "False" })
        .replaceAll("\n", yaml.newline);
      patches.push(yaml.append(owner, yaml.shift(block, yaml.indent(owner))));
    }
  }
  return yaml.patch(patches);
}
