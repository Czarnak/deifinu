import { isMap, isScalar, isSeq, visit, type Pair, type Scalar, type YAMLMap } from "yaml";
import { getItemDescription } from "./catalogue";
import { checkboxSelection } from "./controlParts";
import { appendFlowProperty } from "./flowYaml";
import type { ScreenSourceFiles } from "./screenEdits";
import { SourcePatches, sourceDocument } from "./sourcePatches";
import { entry, mapAt, reject, scalarAt, StructuralYaml } from "./structuralYaml";
import { requireStaticProperty } from "./typedProperties";

interface LocaleSeed {
  languages?: readonly string[];
  defaultLanguage?: string;
}

export interface ItemFontEdit {
  family?: string;
  size?: number;
  italic?: boolean;
  underline?: boolean;
  strikeout?: boolean;
  weight?: number;
}

export type LocalizedItemOperation = LocaleSeed & { item: string; layer?: string } & (
  | { op: "setItemTexts"; property?: "Text" | "AlternateText"; selectionItem?: string; values: Readonly<Record<string, string>> }
  | { op: "setItemFonts"; values: Readonly<Record<string, ItemFontEdit>> }
);

interface LocalizedLanguageProfile {
  languages: readonly string[];
  defaultLanguage: string;
}

const kinds = {
  text: { root: "TextLibraries", name: "TextLibrary", item: "HmiText", field: "Text", key: "Text_" },
  font: { root: "FontDescLibraries", name: "FontLibrary", item: "HmiFont", field: "FontDescription", key: "Font_" },
} as const;
type CompanionKind = keyof typeof kinds;

const cultureName = /^[a-z]{2,3}(?:-[A-Z][a-z]{3})?(?:-(?:[A-Z]{2}|[0-9]{3}))?$/u;
const validLocale = (locale: string) => /^[a-z]{2,3}(?:-[a-z]{4})?(?:-(?:[a-z]{2}|[0-9]{3}))?$/iu.test(locale);
const validFamily = (family: string) => family.trim().length > 0 && !/[;\p{Cc}]/u.test(family);
const validSize = (size: number) => Number.isFinite(size) && size > 0;
const validWeight = (weight: number) => Number.isInteger(weight) && weight >= 0 && weight <= 1000;

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isFontEdit(value: unknown): value is ItemFontEdit {
  if (!isRecord(value) || !Object.keys(value).length) return false;
  return Object.entries(value).every(([key, field]) => {
    switch (key) {
      case "family": return typeof field === "string" && validFamily(field);
      case "size": return typeof field === "number" && validSize(field);
      case "weight": return typeof field === "number" && validWeight(field);
      case "italic":
      case "underline":
      case "strikeout": return typeof field === "boolean";
      default: return false;
    }
  });
}

export function isLocalizedItemOperation(value: Record<string, unknown>): value is LocalizedItemOperation & Record<string, unknown> {
  const { op, item, layer, values, languages, defaultLanguage } = value;
  if (typeof item !== "string" || !item.trim() || (layer !== undefined && (typeof layer !== "string" || !layer.trim()))
    || !isRecord(values) || !Object.keys(values).length
    || !Object.keys(values).every(validLocale)
    || (languages !== undefined && (!Array.isArray(languages) || !languages.length
      || !languages.every((culture) => typeof culture === "string" && validLocale(culture))))
    || (defaultLanguage !== undefined && (typeof defaultLanguage !== "string" || !validLocale(defaultLanguage)))) return false;
  if (op === "setItemFonts") return Object.values(values).every(isFontEdit);
  return op === "setItemTexts"
    && (value.property === undefined || value.property === "Text" || value.property === "AlternateText")
    && (value.selectionItem === undefined || (typeof value.selectionItem === "string" && value.selectionItem.trim().length > 0 &&
      (value.property === undefined || value.property === "Text")))
    && Object.values(values).every((text) => typeof text === "string");
}

function profile(languages: readonly string[], primary: unknown): LocalizedLanguageProfile {
  if (!languages.length || !languages.every(validLocale)
    || new Set(languages.map((locale) => locale.toLowerCase())).size !== languages.length) {
    return reject("invalid_localized_languages", "Supply a nonempty list of distinct HMI language identifiers.");
  }
  const selected = primary === undefined ? languages[0] :
    typeof primary === "string" ? languages.find((locale) => locale.toLowerCase() === primary.toLowerCase()) : undefined;
  if (!selected) return reject("invalid_localized_languages", "The default language is not present in the HMI language list.");
  return { languages, defaultLanguage: selected };
}

function newProfile(languages: readonly string[], primary: string | undefined, property: string): LocalizedLanguageProfile {
  if (!languages.every((locale) => cultureName.test(locale))) {
    return reject("invalid_localized_languages", "Use canonical culture names such as en-US or pl-PL for a new companion.", property);
  }
  return profile(languages, primary);
}

function requestedValues<T>(
  values: Readonly<Record<string, T>>, profile: LocalizedLanguageProfile, kind: CompanionKind, property: string,
): Map<string, T> {
  const entries = Object.entries(values);
  const requested = new Map(entries.map(([locale, value]) => [locale.toLowerCase(), value]));
  const unsupported = entries.find(([locale]) =>
    !profile.languages.some((captured) => captured.toLowerCase() === locale.toLowerCase()));
  if (unsupported) {
    return reject("unknown_localized_language",
      `'${unsupported[0]}' is outside the captured ${kinds[kind].name} languages. Use ${profile.languages.join(", ")}.`, property);
  }
  if (requested.size !== entries.length) {
    return reject("unknown_localized_language", "List each language once.", property);
  }
  return requested;
}

function readLibrary(source: string, kind: CompanionKind) {
  const document = sourceDocument(source);
  const spec = kinds[kind];
  const library = document.getIn([spec.root, spec.name], true);
  if (document.errors.length || !isMap(library)) {
    return reject("invalid_localized_library", `The ${spec.name} companion is missing or invalid.`, spec.field);
  }
  visit(document, {
    Alias: () => reject("unsupported_yaml_layout", "Companion libraries with YAML aliases cannot be edited."),
  });
  const raw = library.get("Languages", true);
  const languages = isSeq(raw) ? raw.items.map((node) =>
    isScalar(node) && typeof node.value === "string" ? node.value : "") : [];
  return { library, profile: profile(languages, library.get("DefaultLanguage")) };
}

function readLocalizedLanguageProfile(
  source: string | undefined, kind: CompanionKind,
): LocalizedLanguageProfile | undefined {
  return source === undefined ? undefined : readLibrary(source, kind).profile;
}

export function newItemTextProfile(
  files: ScreenSourceFiles, projectLanguages: readonly string[] | undefined, translations: Readonly<Record<string, string>> | undefined,
): LocalizedLanguageProfile {
  const captured = readLocalizedLanguageProfile(files.textLibrary, "text")
    ?? readLocalizedLanguageProfile(files.fontLibrary, "font");
  if (captured) return captured;
  if (projectLanguages?.length) {
    // The manifest combines languages from several libraries and carries no screen default.
    const supplied = new Set(Object.keys(translations ?? {}).map((locale) => locale.toLowerCase()));
    const primary = projectLanguages.find((locale) => supplied.has(locale.toLowerCase()));
    return newProfile(projectLanguages, primary, "Text");
  }
  const supplied = translations ? Object.keys(translations) : ["en-US"];
  return newProfile(supplied, supplied.includes("en-US") ? "en-US" : undefined, "Text");
}

export function newItemTranslations(
  translations: Readonly<Record<string, string>>, profile: LocalizedLanguageProfile,
): Record<string, string> {
  const requested = requestedValues(translations, profile, "text", "Text");
  if (!requested.has(profile.defaultLanguage.toLowerCase())) {
    return reject("invalid_text_language", `Supply a translation for the default language ${profile.defaultLanguage}.`, "Text");
  }
  // An absent language slot lets TIA insert its own label on import.
  return Object.fromEntries(profile.languages.map((locale) => [locale, requested.get(locale.toLowerCase()) ?? ""] as const));
}

interface ExistingEntry {
  pair: Pair;
  key: Scalar;
  values: Scalar<string>[];
}

function readEntry(library: YAMLMap | undefined, kind: CompanionKind, reference: string, count: number): ExistingEntry {
  const spec = kinds[kind];
  const entries = library && mapAt(library, "Entries");
  const pair = entries && entry(entries, reference.slice(spec.name.length + 1));
  const field = isMap(pair?.value) && pair.value.get(spec.field, true);
  const nodes = isSeq(field) ? field.items : [field];
  if (!pair || !isScalar(pair.key) || !isMap(pair.value) || pair.value.get("ObjectType") !== spec.item
    || nodes.length !== count || !nodes.every((node): node is Scalar<string> => isScalar(node) && typeof node.value === "string")) {
    return reject("missing_localized_entry", `The companion entry ${reference} does not match the captured languages.`, spec.field);
  }
  return { pair, key: pair.key, values: nodes };
}

function binary(value: string): boolean | undefined {
  if (/^(?:true|1)$/iu.test(value)) return true;
  if (/^(?:false|0)$/iu.test(value)) return false;
  return undefined;
}

export function readItemFont(description: string): Required<ItemFontEdit> | undefined {
  const fields = description.split(";").map((field) => field.trim());
  if (fields.length !== 6) return undefined;
  const [family = "", size, italic, underline, strikeout, weight] = fields;
  const flags = [italic, underline, strikeout].map((flag) => binary(flag ?? ""));
  if (!validFamily(family) || !size || !validSize(Number(size)) || !weight || !validWeight(Number(weight))
    || !flags.every((flag): flag is boolean => flag !== undefined)) return undefined;
  return {
    family, size: Number(size), italic: flags[0]!, underline: flags[1]!, strikeout: flags[2]!, weight: Number(weight),
  };
}

function updateFont(before: string, fallback: string, edit: ItemFontEdit): string {
  const captured = before || fallback;
  const existing = captured ? readItemFont(captured) : undefined;
  if (captured && !existing) return reject("invalid_font_description", "The captured font does not use a valid six-field description.", "Font");
  const { family, size, italic, underline, strikeout, weight } = { ...existing, ...edit };
  if (!family || size === undefined) return reject("incomplete_font_description", "Supply a font family and size for this language.", "Font");
  const fields = captured.split(";");
  return [
    edit.family === undefined && existing ? fields[0] : family.trim(),
    edit.size === undefined && existing ? fields[1] : size,
    edit.italic === undefined && existing ? fields[2] : Number(italic ?? false),
    edit.underline === undefined && existing ? fields[3] : Number(underline ?? false),
    edit.strikeout === undefined && existing ? fields[4] : Number(strikeout ?? false),
    edit.weight === undefined && existing ? fields[5] : (weight ?? 400),
  ].join(";");
}

function patchItemScalar(
  yaml: StructuralYaml, destination: YAMLMap, property: string, value: string,
): string {
  const node = scalarAt(destination, property);
  if (node) {
    const patches = new SourcePatches(yaml.source);
    if (!patches.replace(node, value)) return reject("unsupported_yaml_layout", `The ${property} value cannot be edited.`, property);
    return patches.finish();
  }
  if (destination.has(property)) return reject("unsupported_yaml_layout", `The ${property} value is not a scalar.`, property);
  return appendItemProperty(yaml, destination, property, value);
}

function appendItemProperty(yaml: StructuralYaml, destination: YAMLMap, property: string, value: string | object): string {
  if (destination.flow) return appendFlowProperty(yaml, destination, property, value);
  return yaml.patch([yaml.append(destination, yaml.generate({ [property]: value }, yaml.indent(destination)))]);
}

function writeFontPart(yaml: StructuralYaml, item: YAMLMap, legacy: Scalar | undefined, reference: string): string {
  const definition = { ObjectType: "HmiFontPart", Description: reference };
  if (!legacy) return appendItemProperty(yaml, item, "Font", definition);
  if (!legacy.range || legacy.anchor || legacy.tag || legacy.srcToken?.type === "block-scalar") {
    return reject("unsupported_yaml_layout", "The captured scalar font has no editable range.", "Font");
  }
  const [start, end] = legacy.range;
  return yaml.patch([{ start, end, text: JSON.stringify(definition) }]);
}

function nextKey(yaml: StructuralYaml, library: YAMLMap | undefined, kind: CompanionKind): string {
  const { name, key } = kinds[kind];
  const entries = library && mapAt(library, "Entries");
  for (let number = 1; ; number++) {
    const candidate = key + number;
    if (!entries?.has(candidate) && !yaml.source.includes(`${name}.${candidate}`)) return candidate;
  }
}

export function editLocalizedItem(
  yaml: StructuralYaml, item: YAMLMap, type: string, files: ScreenSourceFiles, operation: LocalizedItemOperation,
  projectLanguages?: readonly string[],
): ScreenSourceFiles & { localizedLanguages: readonly string[] } {
  const kind = operation.op === "setItemTexts" ? "text" : "font";
  const property = operation.op === "setItemTexts" ? operation.property ?? "Text" : "Font";
  const choice = operation.op === "setItemTexts" ? operation.selectionItem : undefined;
  const spec = kinds[kind];
  if (choice === undefined && !getItemDescription(type)?.properties.some((entry) => entry.kind === kind && entry.vciPath.length === 1
    && entry.vciPath[0] === property)) {
    return reject("invalid_item_property", `${type} does not support editing ${property}.`, property);
  }
  const path = choice !== undefined ? ["SelectionItems", choice, "Text"]
    : kind === "font" ? ["Font", "Description"] : [property];
  requireStaticProperty(item, path, path.join("."));
  const font = kind === "font" ? mapAt(item, "Font") : undefined;
  const legacyFont = kind === "font" && !font ? scalarAt(item, "Font") : undefined;
  if (kind === "font" && (font ? font.get("ObjectType") !== "HmiFontPart"
    : item.has("Font") && typeof legacyFont?.value !== "string")) {
    return reject("invalid_font_part", "The item's font is not an editable font description or HmiFontPart.", property);
  }
  const referenceParent = choice !== undefined ? checkboxSelection(item, choice) : font ?? item;
  const referenceKey = font ? "Description" : property;
  const existingValue = referenceParent.get(referenceKey);
  if (existingValue !== undefined && typeof existingValue !== "string") {
    return reject("unsupported_yaml_layout", `The ${referenceKey} value is not editable text.`, property);
  }
  const source = kind === "text" ? files.textLibrary : files.fontLibrary;
  const companion = source === undefined ? undefined : readLibrary(source, kind);
  const peerSource = kind === "text" ? files.fontLibrary : files.textLibrary;
  const peer = source === undefined
    ? readLocalizedLanguageProfile(peerSource, kind === "text" ? "font" : "text") : undefined;
  const projectSeed = !companion && !peer && projectLanguages?.length ? projectLanguages : undefined;
  if (projectSeed && (operation.languages ?? []).some((language) =>
    !projectSeed.some((locale) => locale.toLowerCase() === language.toLowerCase()))) {
    return reject("unknown_localized_language", "Choose seed languages already captured by the project.", property);
  }
  const seed = projectSeed ?? operation.languages ?? Object.keys(operation.values);
  const languages = companion?.profile ?? peer ?? newProfile(seed, operation.defaultLanguage, property);
  const requested = requestedValues<string | ItemFontEdit>(operation.values, languages, kind, property);
  const previous = existingValue?.startsWith(`${spec.name}.`)
    ? readEntry(companion?.library, kind, existingValue, languages.languages.length) : undefined;
  const before = languages.languages.map((_locale, index) => previous?.values[index]?.value ?? (previous ? "" : existingValue ?? ""));
  const defaultIndex = languages.languages.indexOf(languages.defaultLanguage);
  const after = languages.languages.map((locale, index) => {
    const beforeValue = before[index] ?? "";
    const value = requested.get(locale.toLowerCase());
    if (value === undefined) return beforeValue;
    return typeof value === "string" ? value : updateFont(beforeValue, before[defaultIndex] ?? "", value);
  });
  if ((previous || (kind === "font" && existingValue !== undefined))
    && before.every((value, index) => value === after[index])) {
    return { ...files, localizedLanguages: languages.languages };
  }
  if (kind === "font" && !previous && after.some((description) => !description)) {
    return reject("incomplete_font_description", "Supply a first font description for every captured language.", "Font");
  }

  const key = nextKey(yaml, companion?.library, kind);
  const reference = `${spec.name}.${key}`;
  let newCompanion: string;
  if (source !== undefined && companion) {
    const companionYaml = new StructuralYaml(source);
    const entries = mapAt(companion.library, "Entries");
    if (companion.library.flow || entries?.flow) {
      if (!entries && companion.library.has("Entries")) {
        return reject("invalid_localized_library", "The companion Entries field is not a mapping.", property);
      }
      const oldPart = previous?.pair.value;
      const definition = {
        ...(isMap(oldPart) ? oldPart.toJSON() as Record<string, unknown> : { ObjectType: spec.item }),
        [spec.field]: after,
      };
      newCompanion = entries ? appendFlowProperty(companionYaml, entries, key, definition)
        : appendFlowProperty(companionYaml, companion.library, "Entries", { [key]: definition });
    } else {
      const newEntry = previous
        ? companionYaml.replaceScalars(companionYaml.pairSpan(previous.pair), [
          [previous.key, key], ...previous.values.flatMap((node, index): [Scalar, string][] =>
            node.value === after[index] ? [] : [[node, after[index]!]]),
        ])
        : companionYaml.generate({
          [key]: { ObjectType: spec.item, [spec.field]: after },
        }, companionYaml.childIndent(companion.library, "Entries"));
      newCompanion = companionYaml.patch([companionYaml.appendTo(companion.library, "Entries", newEntry)]);
    }
  } else {
    newCompanion = ["#Version: 2.0", "#DirectExport", "", ""].join(yaml.newline) + yaml.generate({
      [spec.root]: { [spec.name]: {
        ...(kind === "text"
          ? { ObjectType: "HmiTextLibrary", Type: "Text" }
          : { ObjectType: "HmiFontDescLibrary", Type: "Font" }),
        Languages: languages.languages, DefaultLanguage: languages.defaultLanguage,
        Entries: { [key]: { ObjectType: spec.item, [spec.field]: after } },
      } },
    }, 0);
  }
  const updated = kind === "font" && !font
    ? writeFontPart(yaml, item, legacyFont, reference)
    : patchItemScalar(yaml, referenceParent, referenceKey, reference);
  return {
    ...files, source: updated, ...(kind === "text" ? { textLibrary: newCompanion } : { fontLibrary: newCompanion }),
    localizedLanguages: languages.languages,
  };
}
