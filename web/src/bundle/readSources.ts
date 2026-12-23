import { isScalar, parseDocument, visit } from "yaml";
import type { Bundle, ScreenView } from "../generated/types";
import type {
  BundleEntry,
  BundleScreenLibraries,
  BundleSourceDiagnostic,
  BundleTag,
  BundleTagTable,
  BundleTagType,
} from "./types";

const MIB = 1024 * 1024;
const MAX_YAML_FILE_SIZE = 16 * MIB;
const MAX_YAML_SOURCE_SIZE = 64 * MIB;
const SCREEN_SUFFIX = ".screen.hmi.yml";
const TAG_GROUPS = ["SimpleTags", "StructureTags", "ArrayTags"] as const;
const TAG_METADATA = new Set(["Description", "Comment", "Connection", "StructureType", "Length", "LowerBound",
  "UpperBound", "MinValue", "MaxValue", "Precision"]);
const utf8 = new TextEncoder();

interface SourceLibraries {
  screenLibraries: ReadonlyMap<string, BundleScreenLibraries>;
  tagTables: readonly BundleTagTable[];
  tagTypes?: readonly BundleTagType[];
  sourceDiagnostics: readonly BundleSourceDiagnostic[];
}

type YamlMap = ReadonlyMap<string, unknown>;

function parseSourceMap(raw: string): YamlMap | undefined {
  // The parser's default duplicate check compares each key to every earlier
  // key. A single SimpleTags map can contain tens of thousands of entries.
  const document = parseDocument(raw, {
    schema: "failsafe", stringKeys: true, prettyErrors: false, uniqueKeys: false,
  });
  if (document.errors.length || document.warnings.length) throw new Error("Could not read YAML syntax.");
  // Check decoded keys before toJS can overwrite a duplicate, including in
  // nested flow maps and sequences. This reader accepts string keys only.
  visit(document, {
    Map(_, map) {
      const seen = new Set<string>();
      for (const { key } of map.items) {
        if (!isScalar(key) || typeof key.value !== "string" || seen.has(key.value)) {
          throw new Error("Invalid or duplicate YAML key.");
        }
        seen.add(key.value);
      }
    },
  });
  return mapping(document.toJS({ mapAsMap: true, maxAliasCount: 0 }));
}

function mapping(value: unknown): YamlMap | undefined {
  return value instanceof Map ? value as YamlMap : undefined;
}

function scalar(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

function scalarAt(map: YamlMap, key: string): string | undefined {
  return scalar(map.get(key));
}

function localizedEntries(
  root: YamlMap,
  property: string,
  bundleLanguages: readonly string[],
): ReadonlyMap<string, Readonly<Record<string, string>>> {
  const resolved = new Map<string, Readonly<Record<string, string>>>();
  for (const [name, rawLibrary] of root) {
    const library = mapping(rawLibrary);
    if (!library) continue;
    const entries = mapping(library.get("Entries"));
    if (!entries) continue;

    const declared: unknown = library.get("Languages");
    const cultures: readonly unknown[] = Array.isArray(declared) ? declared : bundleLanguages;
    const primary = scalarAt(library, "DefaultLanguage");
    for (const [id, rawEntry] of entries) {
      const field = mapping(rawEntry)?.get(property);
      const values: readonly unknown[] = Array.isArray(field) ? field : [field];
      const variants = new Map<string, string>();
      for (let i = 0; i < values.length; i++) {
        const culture = scalar(cultures[i]) ?? (i === 0 ? primary : undefined);
        const value = scalar(values[i]);
        if (culture !== undefined && value !== undefined) variants.set(culture, value);
      }

      // Keep the text library's own fallback first while preserving the original locale mapping.
      const preferred = primary === undefined ? undefined : variants.get(primary);
      if (primary !== undefined && preferred !== undefined) {
        variants.delete(primary);
        resolved.set(`${name}.${id}`, Object.fromEntries([[primary, preferred], ...variants]));
      } else if (variants.size > 0) {
        resolved.set(`${name}.${id}`, Object.fromEntries(variants));
      }
    }
  }
  return resolved;
}

function tag(name: string, value: unknown): BundleTag | undefined {
  const fields = mapping(value);
  if (!fields) return undefined;
  const members = new Map<string, unknown>(mapping(fields.get("Members")));
  let metadata: Record<string, string> | undefined;
  for (const [key, member] of fields) {
    // The exported StructureTags/ArrayTags tables encode children as .Name or .Index.
    if (key.startsWith(".") && key.length > 1) members.set(key.slice(1), member);
    if (TAG_METADATA.has(key) && typeof member === "string") (metadata ??= {})[key] = member;
  }
  const children: BundleTag[] = [];
  for (const [key, member] of members) {
    const child = tag(key, member);
    if (child) children.push(child);
  }
  const startValue = scalarAt(fields, "InitialValue") ?? scalarAt(fields, "StartValue");
  return {
    name,
    dataType: scalarAt(fields, "DataType") ?? scalarAt(fields, "StructureType") ?? "Unknown",
    ...(startValue === undefined ? {} : { startValue }),
    ...(metadata && { metadata }),
    members: children,
  };
}

function tagTablesIn(root: YamlMap, path: string): BundleTagTable[] {
  const tables = mapping(root.get("TagTables"));
  if (!tables) return [];

  const result: BundleTagTable[] = [];
  for (const [name, rawTable] of tables) {
    const table = mapping(rawTable);
    if (!table) continue;
    const tags: BundleTag[] = [];
    for (const group of TAG_GROUPS) {
      for (const [key, value] of mapping(table.get(group)) ?? []) {
        const item = tag(key, value);
        if (item) tags.push(item);
      }
    }
    result.push({ path, name, tags });
  }
  return result;
}

/** Reads only the screen companions and relevant device resource documents kept by the producer. */
export async function readSources(
  manifest: Bundle,
  screens: readonly ScreenView[],
  entries: ReadonlyMap<string, BundleEntry>,
): Promise<SourceLibraries> {
  const screenLibraries = new Map<string, BundleScreenLibraries>();
  const tagTables: BundleTagTable[] = [];
  const tagTypes: BundleTagType[] = [];
  const sourceDiagnostics: BundleSourceDiagnostic[] = [];
  if (manifest.schemaVersion === "0.1") return { screenLibraries, tagTables, sourceDiagnostics };

  let remaining = MAX_YAML_SOURCE_SIZE;
  async function loadYaml(path: string): Promise<YamlMap | undefined> {
    const entry = entries.get(path);
    if (!entry) return undefined;
    try {
      const size = await entry.byteLength?.();
      const limit = Math.min(remaining, MAX_YAML_FILE_SIZE);
      const sizeError = limit < MAX_YAML_FILE_SIZE
        ? "YAML exceeds the 64 MiB source budget"
        : "YAML exceeds the 16 MiB file limit";
      if (limit === 0 || (size !== undefined && size > limit)) throw new Error(sizeError);
      const raw = await entry.read();
      if (raw.length > limit) throw new Error(sizeError);
      const bytes = size ?? utf8.encode(raw).byteLength;
      if (bytes > limit) throw new Error(sizeError);
      remaining -= bytes;

      return parseSourceMap(raw);
    } catch (error) {
      const message = error instanceof Error && error.message.startsWith("YAML exceeds")
        ? error.message
        : "Could not read YAML from the bundle.";
      sourceDiagnostics.push({ path, message });
      return undefined;
    }
  }

  const companions = new Map<string, string | undefined>();
  for (const path of manifest.contents.sources ?? []) {
    const lower = path.toLowerCase();
    companions.set(lower, companions.has(lower) ? undefined : path);
  }
  async function loadCompanion(
    stem: string,
    suffix: string,
    root: string,
    value: string,
  ): Promise<ReadonlyMap<string, Readonly<Record<string, string>>>> {
    const expected = `${stem}${suffix}`;
    const path = companions.get(expected.toLowerCase());
    if (!path) {
      if (companions.has(expected.toLowerCase())) {
        sourceDiagnostics.push({ path: expected, message: "Several entries match this screen companion." });
      }
      return new Map();
    }
    const document = await loadYaml(path);
    if (!document) return new Map();
    const libraries = mapping(document.get(root));
    if (libraries) return localizedEntries(libraries, value, manifest.languages);
    sourceDiagnostics.push({ path, message: `Missing ${root} mapping in the screen companion.` });
    return new Map();
  }

  for (const screen of screens) {
    if (!screen.sourcePath.toLowerCase().endsWith(SCREEN_SUFFIX)) continue;
    const stem = `source/${screen.sourcePath.slice(0, -SCREEN_SUFFIX.length)}.screen`;
    const texts = await loadCompanion(stem, ".TextLibrary.hmi.yml", "TextLibraries", "Text");
    const fonts = await loadCompanion(stem, ".FontLibrary.hmi.yml", "FontDescLibraries", "FontDescription");
    screenLibraries.set(screen.sourcePath, { texts, fonts });
  }

  for (const path of new Set(manifest.contents.resources ?? [])) {
    if (!path.startsWith("source/") || !path.toLowerCase().endsWith(".hmi.yml")) continue;
    const document = await loadYaml(path);
    if (!document) continue;
    tagTables.push(...tagTablesIn(document, path));
    for (const [name, rawType] of mapping(document.get("StructureTagTypes")) ?? []) {
      const type = tag(name, rawType);
      if (type) tagTypes.push({ path, name, members: type.members });
    }
  }
  return { screenLibraries, tagTables, ...(tagTypes.length && { tagTypes }), sourceDiagnostics };
}
