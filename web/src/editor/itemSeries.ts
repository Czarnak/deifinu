import { isMap, type Pair, type Scalar, type YAMLMap } from "yaml";
import { validateTiaName } from "./importDiagnostics";
import { ClipboardReferences, type ClipboardTagReference } from "./itemClipboard";
import { editItemGeometry, isGeometryInteger } from "./itemGeometryEdits";
import { MAX_VCI_SOURCE_BYTES, vciSourceBytes } from "./projection/yaml";
import type { ScreenSourceFiles } from "./screenEdits";
import { sourceDocument } from "./sourcePatches";
import { mapAt, reject, StructuralYaml } from "./structuralYaml";

export interface SeriesTagRule {
  from: string;
  pattern: string;
}

export interface DuplicateSeriesOperation {
  op: "duplicateSeries";
  item: string;
  layer?: string;
  namePattern: string;
  start: number;
  count: number;
  padding: number;
  dx: number;
  dy: number;
  tagRules: readonly SeriesTagRule[];
}

export interface SeriesPreviewRow {
  index: number;
  name: string;
  dx: number;
  dy: number;
  children?: readonly string[];
  tags: readonly { item: string; from: string; to: string }[];
}

interface SeriesLocation {
  key: Scalar;
  pair: Pair;
  item: YAMLMap;
  name: string;
  type: string;
}

export const maxSeriesCount = 50;
export const maxSeriesIndex = 999_999;
export const maxSeriesPadding = String(maxSeriesIndex).length;

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isExactName(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0 && !/\p{Cc}/u.test(value);
}

function isIndexPattern(value: unknown): value is string {
  return isExactName(value) && /^[^{}]*\{n\}[^{}]*$/u.test(value);
}

export function isDuplicateSeriesOperation(
  value: Record<string, unknown>,
): value is DuplicateSeriesOperation & Record<string, unknown> {
  const { item, layer, namePattern, start, count, padding, dx, dy, tagRules } = value;
  return value.op === "duplicateSeries" && isExactName(item) && (layer === undefined || isExactName(layer))
    && isIndexPattern(namePattern) && isGeometryInteger(start) && start >= 0
    && isGeometryInteger(count) && count >= 1 && count <= maxSeriesCount && start + count - 1 <= maxSeriesIndex
    && isGeometryInteger(padding) && padding >= 0 && padding <= maxSeriesPadding
    && isGeometryInteger(dx) && isGeometryInteger(dy)
    && Array.isArray(tagRules) && tagRules.every((rule) => isRecord(rule) && isExactName(rule.from) && isIndexPattern(rule.pattern));
}

function reserveName(name: string, names: Set<string>): void {
  const problem = validateTiaName(name);
  if (problem) reject("invalid_tia_name", problem);
  const normalized = name.normalize("NFC").toLowerCase();
  if (names.has(normalized)) reject("duplicate_series_item", `An item with the name '${name}' would already exist in the screen.`);
  names.add(normalized);
}

export function duplicateItemSeries(
  files: ScreenSourceFiles, yaml: StructuralYaml, source: SeriesLocation, children: readonly SeriesLocation[],
  occupied: readonly string[], operation: DuplicateSeriesOperation,
): ScreenSourceFiles & { seriesPreview: SeriesPreviewRow[]; seriesTags: ClipboardTagReference[] } {
  const rules = new Map(operation.tagRules.map(({ from, pattern }) => [from, pattern]));
  if (rules.size !== operation.tagRules.length) reject("duplicate_series_tag_rule", "Supply exactly one rule for each source tag.");
  const used = new Set<string>();
  const names = new Set(occupied.map((name) => name.normalize("NFC").toLowerCase()));
  const copies = Array.from({ length: operation.count }, (_, ordinal) => {
    const index = operation.start + ordinal;
    const suffix = String(index).padStart(operation.padding, "0");
    const name = operation.namePattern.replace("{n}", suffix);
    reserveName(name, names);
    const childNames = children.map((child) => {
      const childName = `${name}_${child.name}`;
      reserveName(childName, names);
      return childName;
    });
    const dx = operation.dx * (ordinal + 1);
    const dy = operation.dy * (ordinal + 1);
    if (!isGeometryInteger(dx) || !isGeometryInteger(dy)) {
      reject("series_position_out_of_range", `The displacement for '${name}' is outside the supported range.`);
    }
    return { index, suffix, name, childNames, dx, dy };
  });

  const references = new ClipboardReferences(files, files);
  const preview: SeriesPreviewRow[] = [];
  const sourceSpan = yaml.pairSpan(source.pair);
  let bytesRemaining = MAX_VCI_SOURCE_BYTES - vciSourceBytes(files.source) - yaml.insert(sourceSpan.end, "").text.length;
  const blocks = copies.map(({ index, suffix, name, childNames, dx, dy }) => {
    const updates: [Scalar, string][] = [[source.key, name]];
    const owners = new Map([[source.item, name]]);
    children.forEach((child, at) => {
      const childName = childNames[at]!;
      updates.push([child.key, childName]);
      owners.set(child.item, childName);
    });
    const tags = new Map<string, { item: string; from: string; to: string }>();
    updates.push(...references.rebase(source.item, owners, (from, item) => {
      const rule = rules.get(from);
      if (rule === undefined) return reject("missing_series_tag_rule", `Supply an exact series rule for '${from}'.`);
      used.add(from);
      const to = rule.replace("{n}", suffix);
      tags.set(JSON.stringify([item, from, to]), { item, from, to });
      return to;
    }));
    preview.push({ index, name, dx, dy, ...(childNames.length ? { children: childNames } : {}), tags: [...tags.values()] });
    let block = yaml.replaceScalars(sourceSpan, updates);
    if (dx !== 0 || dy !== 0) {
      const document = sourceDocument(block);
      const item = !document.errors.length && isMap(document.contents) ? mapAt(document.contents, name) : undefined;
      if (!item) return reject("invalid_series_item", `The generated item '${name}' cannot be positioned safely.`);
      block = editItemGeometry(new StructuralYaml(block), item, source.type, { op: "moveItemBy", item: name, dx, dy });
    }
    const terminated = yaml.terminated(block);
    bytesRemaining -= vciSourceBytes(terminated, bytesRemaining);
    if (bytesRemaining < 0) reject("series_source_too_large", "The generated series would exceed the 32 MiB VCI screen file limit.");
    return terminated;
  });
  const unused = [...rules.keys()].find((name) => !used.has(name));
  if (unused !== undefined) reject("unused_series_tag_rule", `The selected item has no binding named '${unused}'.`);

  return {
    ...files,
    source: yaml.patch([yaml.insert(sourceSpan.end, blocks.join(""))]),
    seriesTags: references.pastedTags,
    seriesPreview: preview,
    ...(references.textLibrary === undefined ? {} : { textLibrary: references.textLibrary }),
    ...(references.fontLibrary === undefined ? {} : { fontLibrary: references.fontLibrary }),
  };
}
