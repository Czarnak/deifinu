import type { FaceplateListReference, FaceplateListRemapping } from "../../generated/types";
import type { RawProperties } from "./types";
import { record } from "./values";

type ListKind = FaceplateListRemapping["kind"];

function referenceKey(value: unknown): string | undefined {
  if (typeof value === "string") return JSON.stringify([value]);
  if (typeof value === "number") return JSON.stringify([null, value]);
  const ref = record(value);
  if (typeof ref?.elementId === "number")
    return JSON.stringify([ref.objectId ?? null, ref.elementId]);
  return undefined;
}

function referenceValue(ref: FaceplateListReference) {
  if (ref.name !== undefined) return ref.name;
  return ref.objectId === undefined
    ? ref.elementId
    : { objectId: ref.objectId, elementId: ref.elementId };
}

export function faceplateListRemapper(remappings: readonly FaceplateListRemapping[]) {
  const targets = {
    text: new Map<string | undefined, unknown>(),
    graphic: new Map<string | undefined, unknown>(),
  };
  for (const { kind, source, target } of remappings)
    targets[kind].set(referenceKey(referenceValue(source)), referenceValue(target));
  const remap = (kind: ListKind, value: unknown) => targets[kind].get(referenceKey(value));

  return (raw: RawProperties, objectType: string): RawProperties => {
    const remapped = objectType === "HmiSymbolicIOField" ? remap("text", raw.ResourceList) : undefined;
    const dynamics = Object.entries(record(raw.dynamics) ?? {}).flatMap(([property, value]) => {
      const binding = record(value);
      if (binding?.dynamicType !== "ResourceListDynamic" && binding?.dynamicType !== "HmiResourceListDynamic")
        return [];
      const data = record(binding.resourceListDynamic);
      const reference = remap(/graphic$/i.test(property) ? "graphic" : "text", data?.resourceList);
      return reference === undefined ? [] : [[property, { ...binding, resourceListDynamic: { ...data, resourceList: reference } }]];
    });
    if (remapped === undefined && dynamics.length === 0) return raw;
    return {
      ...raw,
      ...(remapped !== undefined && { ResourceList: remapped }),
      ...(dynamics.length > 0 && { dynamics: { ...record(raw.dynamics), ...Object.fromEntries(dynamics) } }),
    };
  };
}
