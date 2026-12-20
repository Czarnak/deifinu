import type { OpenedBundle } from "../bundle";
import type { BundleTag } from "../bundle/types";
import { validateTiaName } from "../editor/importDiagnostics";
import type { ItemBinding } from "../editor/itemBindings";
import type { GraphicList, TextList } from "../generated/types";
import { integerWidth, isRealType, isTextType, scalarType } from "../render/bindings/scalarValues";
import { deviceScope, tagMemberPath } from "../render/bindings/tagValues";

export interface ProjectBindingTag {
  name: string;
  exportName?: string;
  dataType: string;
  structured: boolean;
}

/** Match captured exports by device folder, including those without a named parent folder. */
export function projectBindingTags(bundle: OpenedBundle, screenSourcePath: string): ProjectBindingTag[] {
  const device = deviceScope(screenSourcePath, "screens");
  if (device === undefined) return [];
  const tags: (ProjectBindingTag & { exportName: string })[] = [];
  const names = new Map<string, number>();

  function collect(tag: BundleTag, name: string, exportName: string): void {
    for (const key of new Set([name.toLowerCase(), exportName.toLowerCase()])) {
      names.set(key, (names.get(key) ?? 0) + 1);
    }
    tags.push({ name, exportName, dataType: tag.dataType, structured: tag.members.length > 0 || /(?:array|struct)/iu.test(tag.dataType) });
    for (const member of tag.members) {
      collect(member, tagMemberPath(name, tag.dataType, member.name), `${exportName}.${member.name}`);
    }
  }

  for (const table of bundle.tagTables) {
    if (deviceScope(table.path, "hmi tags") !== device) continue;
    for (const tag of table.tags) collect(tag, tag.name, tag.name);
  }
  return tags.flatMap(({ name, exportName, ...tag }) => {
    if (names.get(name.toLowerCase()) !== 1 || !name.trim() || /[\p{Cc}]/u.test(name)) return [];
    return [{ name, ...tag, ...(name !== exportName && names.get(exportName.toLowerCase()) === 1 && { exportName }) }];
  })
    .sort((left, right) => left.name.localeCompare(right.name));
}

export function findProjectBindingTag(tags: readonly ProjectBindingTag[], name: string): ProjectBindingTag | undefined {
  const normalized = name.toLowerCase();
  return tags.find((tag) => tag.name.toLowerCase() === normalized || tag.exportName?.toLowerCase() === normalized);
}

export function projectBindingRangeInput(tag: ProjectBindingTag | undefined): "DInt" | "LReal" | undefined {
  if (!tag || tag.structured) return undefined;
  const width = integerWidth(tag.dataType);
  if (isRealType(tag.dataType) || width === -32) return "LReal";
  return width !== undefined && Math.abs(width) <= 32 ? "DInt" : undefined;
}

export function projectBindingBitCount(tag: ProjectBindingTag | undefined): number {
  if (!tag || tag.structured) return 0;
  if (scalarType(tag.dataType) === "bool") return 1;
  return Math.abs(integerWidth(tag.dataType) ?? 0);
}

export function canUseProjectBindingList(tag: ProjectBindingTag, mode: ProjectBindingList["mode"]): boolean {
  return !tag.structured && (projectBindingBitCount(tag) > 0 || mode === "value" && isRealType(tag.dataType));
}

export function canUseProjectBindingTag(tag: ProjectBindingTag, kind: ItemBinding["kind"], property: string): boolean {
  if (tag.structured) return false;
  if (kind === "range") return projectBindingRangeInput(tag) !== undefined;
  if (kind === "bit") return projectBindingBitCount(tag) > 0;
  if (kind === "graphicList" || kind === "textList") return canUseProjectBindingList(tag, "value");
  const bool = scalarType(tag.dataType) === "bool";
  return property === "Visible" || property === "Enabled" || property === "IsAlternateState"
    ? bool
    : bool || integerWidth(tag.dataType) !== undefined || isRealType(tag.dataType) || isTextType(tag.dataType);
}

export interface ProjectBindingList {
  name: string;
  reference: string;
  mode: "value" | "bit" | "bit-number";
}

export function projectBindingLists(bundle: OpenedBundle, kind: "textList" | "graphicList"): ProjectBindingList[] {
  const lists: Readonly<Record<string, TextList | GraphicList | undefined>> | undefined =
    kind === "textList" ? bundle.lists?.textLists : bundle.lists?.graphicLists;
  return Object.entries(lists ?? {}).flatMap(([name, list]) => {
    if (!list || validateTiaName(name)) return [];
    if (list.id !== undefined && (name === `list-${list.id}` ||
        list.objectId !== undefined && name === `list-${list.objectId}-${list.id}`)) return [];
    return [{ name, reference: `@Default.${name}`, mode: list.mode }];
  }).sort((left, right) => left.name.localeCompare(right.name));
}
