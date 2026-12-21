import { maxEmbedDepth } from "../render/view/faceplateInstances";
import type { BundleFaceplate } from "./types";

/** Match each bundle-local path to the exact definition named by the container and manifest. */
export function validateNestedFaceplates(faceplates: ReadonlyMap<string, BundleFaceplate>): string[] {
  const problems: string[] = [];
  for (const [path, { definition, reference }] of faceplates) {
    const items = definition.screenItems ?? [];
    const ids = new Map<string, number>();
    for (const item of items) {
      if (typeof item.elementId === "string" || Number.isSafeInteger(item.elementId)) {
        const id = String(item.elementId);
        ids.set(id, (ids.get(id) ?? 0) + 1);
      }
    }

    const tokens = new Map<string, unknown>();
    for (const item of items) {
      if (item.type !== "HmiFaceplateContainer") continue;
      const id = typeof item.elementId === "string" || Number.isSafeInteger(item.elementId)
        ? String(item.elementId) : "";
      if (!id || ids.get(id) !== 1 || typeof item.properties?.ContainedType !== "string") {
        problems.push(`${path}: a nested container requires a unique element ID and exact compiled type.`);
        continue;
      }
      tokens.set(id, item.properties.ContainedType);
    }

    const linked = new Set<string>();
    for (const child of reference.children ?? []) {
      const target = faceplates.get(child.path);
      if (
        linked.has(child.itemId) || tokens.get(child.itemId) !== child.containedType ||
        target?.reference.contentHash?.toLowerCase() !== child.contentHash.toLowerCase() ||
        target.reference.type !== child.type || target.reference.version !== child.version ||
        target.reference.containedType !== child.containedType ||
        target.definition.type !== child.type || target.definition.version !== child.version ||
        target.definition.compiledName !== child.containedType
      ) {
        problems.push(`${path}: invalid nested faceplate link for element ${JSON.stringify(child.itemId)}.`);
      }
      linked.add(child.itemId);
    }
    for (const id of tokens.keys()) {
      if (!linked.has(id))
        problems.push(`${path}: missing nested faceplate link for element ${JSON.stringify(id)}.`);
    }
    const remapped = new Set<string>();
    for (const { kind, source } of reference.listRemappings ?? []) {
      const key = JSON.stringify([kind, source.name, source.objectId, source.elementId]);
      if (remapped.has(key))
        problems.push(`${path}: more than one remapping for the same ${kind} list.`);
      remapped.add(key);
    }
  }
  if (problems.length) return problems;

  const depths = new Map<string, number>();
  const visiting = new Set<string>();
  function depth(path: string): number | undefined {
    if (visiting.size >= maxEmbedDepth || visiting.has(path)) return undefined;
    const cached = depths.get(path);
    if (cached !== undefined) return cached + visiting.size <= maxEmbedDepth ? cached : undefined;
    visiting.add(path);
    let result = 1;
    for (const child of faceplates.get(path)?.reference.children ?? []) {
      const at = depth(child.path);
      if (at === undefined) return undefined;
      result = Math.max(result, at + 1);
    }
    visiting.delete(path);
    depths.set(path, result);
    return result;
  }

  for (const path of faceplates.keys()) {
    if (depth(path) === undefined) {
      return [`${path}: a nested faceplate chain is cyclic or exceeds the supported depth.`];
    }
  }
  return problems;
}
