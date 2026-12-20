import { isNode, type YAMLMap } from "yaml";
import type { EditValue } from "./sourcePatches";
import { reject, type Span, type StructuralYaml } from "./structuralYaml";

/** Append a field to a flow mapping without reserializing any existing entries. */
export function appendFlowProperty(yaml: StructuralYaml, map: YAMLMap, key: string, value: EditValue | object): string {
  return yaml.patch(flowPropertyPatches(yaml, map, { [key]: value }));
}

/** Plan new entries against the original source so callers can combine edits. */
export function flowPropertyPatches(
  yaml: StructuralYaml, map: YAMLMap, values: Readonly<Record<string, EditValue | object>>,
): (Span & { text: string })[] {
  const field = Object.entries(values).map(([name, value]) => `${JSON.stringify(name)}: ${JSON.stringify(value)}`).join(", ");
  if (!field) return [];
  const token = map.srcToken;
  const close = token?.type === "flow-collection" ? token.end.find(({ type }) => type === "flow-map-end") : undefined;
  if (token?.type !== "flow-collection" || close === undefined) {
    return reject("unsupported_yaml_layout", "The affected flow map has no editable closing brace.");
  }
  const right = close.offset;
  const tail = token.items.at(-1);
  const trailingComma = tail?.key === undefined && tail?.start.some(({ type }) => type === "comma");
  const last = map.items.at(-1);
  const patches = [];
  if (last && !trailingComma) {
    const lastValue = isNode(last.value) ? last.value : last.key;
    if (!isNode(lastValue) || !lastValue.range) {
      return reject("unsupported_yaml_layout", "The preceding flow field has no editable value range.");
    }
    const afterValue = lastValue.range[1];
    if (afterValue === right) {
      return [{ start: right, end: right, text: ", " + field }];
    }
    // Put the separator before any inline comment that belongs to the preceding field.
    patches.push({ start: afterValue, end: afterValue, text: "," });
  }

  const before = yaml.source.slice(yaml.lineStart(right), right);
  const text = /^ *$/u.test(before)
    ? `  ${field}${yaml.newline}${before}`
    : `${/[{\s]/u.test(yaml.source[right - 1] ?? "") ? "" : " "}${field}`;
  patches.push({ start: right, end: right, text });
  return patches;
}
