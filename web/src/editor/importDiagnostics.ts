import { isMap, type YAMLMap } from "yaml";
import { catalogueTarget, getItemDescription, type CatalogueSourceProfile } from "./catalogue";
import { mappingAt, parseSimaticMapping, scalar, scalarAt } from "./projection/yaml";
import type { ScreenEditDiagnostic } from "./screenEdits";

type DiagnosticDetail = Pick<ScreenEditDiagnostic, "property" | "value" | "suggestion">;
type Diagnostics = (code: string, message: string, detail?: DiagnosticDetail) => void;

export interface ScreenImportOptions {
  screen?: string | null;
  profile?: CatalogueSourceProfile | null;
  /** Exact names and versions in the destination's complete library inventory. */
  knownFaceplateTypes?: readonly string[];
  /** Basenames in the complete retained source directory, with VCI spelling. */
  retainedFiles?: readonly string[];
}

// WinCC Unified object names, rather than the separate rules for device names.
const TIA_RESERVED = new Set('|/\\.,;:"\'<>~#$*?');
const WINDOWS_DEVICE = /^(?:CON|PRN|AUX|NUL|(?:COM|LPT)[1-9¹²³])$/i;

export function validateTiaName(name: string): string | undefined {
  if (!name.trim()) return "A TIA name must contain a non-whitespace character.";
  if (Array.from(name).some((char) => TIA_RESERVED.has(char) || char.charCodeAt(0) < 32)) {
    return "This name contains a character reserved in WinCC Unified object names.";
  }
  return undefined;
}

export function validateVciFileStem(name: string): string | undefined {
  const [stem = ""] = name.split(".", 1);
  if (WINDOWS_DEVICE.test(stem.trimEnd())) {
    return "This name resolves to a Windows device when used as a VCI filename.";
  }
  if (name.endsWith(" ") || name.endsWith(".")) {
    return "A VCI file stem must not end in a space or a period.";
  }
  return validateTiaName(name);
}

const referencePrefixes = new Map([
  ["Screen", ""], ["ContainedType", ""], ["ResourceList", "@Default."],
  ["Graphic", "GraphicCollection."], ["AlternateGraphic", "GraphicCollection."],
]);

export function isResourceReference(property: string): boolean {
  return referencePrefixes.has(property);
}

export function validResourceReference(property: string, value: unknown): boolean {
  const prefix = referencePrefixes.get(property) ?? "";
  return typeof value === "string" && value.startsWith(prefix) && validateTiaName(value.slice(prefix.length)) === undefined;
}

function entries(map: YAMLMap | undefined): [string, YAMLMap][] {
  const result: [string, YAMLMap][] = [];
  for (const { key, value } of map?.items ?? []) {
    const name = scalar(key);
    if (name !== undefined && isMap(value)) result.push([name, value]);
  }
  return result;
}

function reporter(result: ScreenEditDiagnostic[], location: Pick<ScreenEditDiagnostic, "screen" | "item"> = {}): Diagnostics {
  return (code, message, detail = {}) => result.push({ severity: "error", code, message, ...location, ...detail });
}

function read(source: string, invalid: Diagnostics, code: string): YAMLMap | undefined {
  try {
    return parseSimaticMapping(source);
  } catch (error) {
    if (!(error instanceof Error)) throw error;
    invalid(code, error.message);
    return undefined;
  }
}

interface ScreenItem {
  name: string;
  path: string;
  data: YAMLMap;
  type: string | undefined;
  parentGroup: string | undefined;
  skippedGroup: { name: string; path: string } | undefined;
}

function screenItems(screen: string, data: YAMLMap): ScreenItem[] {
  const items: ScreenItem[] = [];
  function collect(
    itemsMap: YAMLMap | undefined,
    base: string,
    parentGroup?: string,
    skippedGroup?: ScreenItem["skippedGroup"],
  ): void {
    for (const [name, data] of entries(itemsMap)) {
      const path = `${base}.Items.${name}`;
      const type = scalarAt(data, "ObjectType");
      const isGroup = type === "HmiGroup";
      const skipped = isGroup && parentGroup !== undefined ? skippedGroup ?? { name, path } : skippedGroup;
      items.push({ name, path, data, type, parentGroup, skippedGroup: skipped });
      collect(mappingAt(data, "Items"), path, isGroup ? name : undefined, skipped);
    }
  }
  for (const [layer, layerData] of entries(mappingAt(data, "Layers"))) {
    collect(mappingAt(layerData, "Items"), `${screen}.Layers.${layer}`);
  }
  return items;
}

function checkScriptReferences(
  scripts: YAMLMap,
  add: (name: string) => Diagnostics,
  retained: ReadonlySet<string> | undefined,
): void {
  for (const [name, data] of entries(scripts)) {
    const report = add(name);
    const value = scalarAt(data, "ScriptFile");
    const detail = { property: "ScriptFile", value };
    if (!value || !/^[^/\\:]+\.hmi\.js$/i.test(value)) {
      report("invalid_script_companion", `Script module "${name}" needs a .hmi.js companion filename in its source directory.`, detail);
    } else if (retained && !retained.has(value)) {
      report("missing_script_companion", `Script module "${name}" references missing companion "${value}".`, detail);
    }
  }
}

function checkPropertySource(
  dynamic: YAMLMap,
  property: string,
  screen: string,
  byPath: ReadonlySet<string>,
  byName: ReadonlyMap<string, readonly string[]>,
  report: Diagnostics,
): void {
  if (scalarAt(dynamic, "ObjectType") !== "HmiPropertyLinkDynamic") return;
  const value = scalarAt(dynamic, "Source");
  if (!value) {
    report("missing_property_source", "The property link has no source.", { property, value });
    return;
  }
  const [, localName, localProperty] = /^([^.]+)\.([^.#]+)$/.exec(value) ?? [];
  if (localName && localProperty) {
    const paths = byName.get(localName);
    if (paths?.length) {
      report("unqualified_property_source", `Source "${value}" needs the full screen item path and a #Property suffix.`, {
        property, value, ...(paths.length === 1 ? { suggestion: `${paths[0]}#${localProperty}` } : {}),
      });
    }
  }
  const qualified = /^([^#]+)#[^#]+$/.exec(value)?.[1];
  if (qualified?.startsWith(`${screen}.Layers.`) && !byPath.has(qualified)) {
    report("missing_property_source", `Source "${value}" does not resolve to an object on screen "${screen}".`, { property, value });
  }
}

function checkOneScreen(
  screen: string,
  data: YAMLMap,
  options: ScreenImportOptions,
  result: ScreenEditDiagnostic[],
): void {
  const report = reporter(result, { screen });
  const screenNameIssue = validateVciFileStem(screen);
  if (screenNameIssue) report("invalid_screen_name", screenNameIssue, { value: screen });
  const items = screenItems(screen, data);
  const byPath = new Set(items.map((item) => item.path));
  const byName = new Map<string, string[]>();
  const skippedChildren = new Map<string, string[]>();
  for (const item of items) {
    const spellings = byName.get(item.name) ?? [];
    spellings.push(item.path);
    byName.set(item.name, spellings);
    if (item.skippedGroup && item.path !== item.skippedGroup.path) {
      const names = skippedChildren.get(item.skippedGroup.path) ?? [];
      names.push(item.name);
      skippedChildren.set(item.skippedGroup.path, names);
    }
  }
  const knownFaceplateTypes = options.knownFaceplateTypes && new Set(options.knownFaceplateTypes);
  const retained = options.retainedFiles && new Set(options.retainedFiles);
  const convertible = mappingAt(data, "ValueConverters");
  const pcRuntime = options.profile?.tiaVersion === catalogueTarget.tiaVersion &&
    options.profile.deviceType === catalogueTarget.deviceType;
  for (const [name, converter] of entries(convertible)) {
    if (scalarAt(converter, "ObjectType") === "HmiValueConverter" && converter.has("Default")) {
      result.push({
        severity: "warning", code: "value_converter_default_ignored", screen, item: name, property: "Default",
        message: `TIA can ignore "${name}.Default" and use the owning dynamized property's value instead.`,
      });
    }
  }
  function checkDynamics(owner: YAMLMap, located: Diagnostics, skippedGroup?: string): void {
    for (const [property, dynamic] of entries(mappingAt(owner, "Dynamics"))) {
      checkPropertySource(dynamic, property, screen, byPath, byName, located);
      const value = scalarAt(dynamic, "ValueConverter");
      if (value === undefined) continue;
      const converter = mappingAt(convertible, value);
      if (!converter || scalarAt(converter, "ObjectType") !== "HmiValueConverter") {
        located("missing_value_converter", `Embedded value converter "${value}" is not defined on screen "${screen}".`, { property, value });
      } else if (skippedGroup) {
        located("nested_group_converter", `TIA can fail to resolve value converter "${value}" when it skips nested group "${skippedGroup}".`, { property, value });
      }
    }
  }
  const scripts = mappingAt(data, "ScriptModules");
  if (scripts) checkScriptReferences(scripts, (item) => reporter(result, { screen, item }), retained);
  checkDynamics(data, report);
  for (const item of items) {
    const located = reporter(result, { screen, item: item.name });
    const nameIssue = validateTiaName(item.name);
    if (nameIssue) located("invalid_item_name", nameIssue, { value: item.name });
    if (item.skippedGroup?.path === item.path) {
      const children = skippedChildren.get(item.path) ?? [];
      const lost = children.length ? ` Its contained objects will also be lost: ${children.join(", ")}.` : "";
      located("nested_group_import_loss", `TIA skips nested group "${item.name}" inside group "${item.parentGroup}".${lost}`);
    }
    // Faceplate instances can expose events declared by their library type, such as a custom relay.
    const description = item.type && item.type !== "HmiFaceplateContainer" ? getItemDescription(item.type) : undefined;
    const events = description?.events;
    if ((pcRuntime && events) || item.type === "HmiGroup") {
      for (const [handler, data] of entries(mappingAt(item.data, "EventHandlers"))) {
        const value = scalarAt(data, "EventName");
        if (value && !(events && events.some((event) => event.name === value))) {
          // For event-only items the engineering enum can omit a retained Runtime event.
          // Keep the source intact without allowing this handler to be authored or replaced.
          if (description?.group === "event-only") {
            result.push({
              severity: "warning", code: "unverified_item_event", screen, item: item.name, property: "EventName", value,
              message: `Event "${value}" in "${handler}" is unverified for ${item.type}. Review it in TIA Portal.`,
            });
            continue;
          }
          located("unsupported_item_event", `Event "${value}" in "${handler}" is not supported on ${item.type} for this profile.`, {
            property: "EventName", value,
          });
        }
      }
    }
    if (item.type === "HmiFaceplateContainer") {
      const value = scalarAt(item.data, "ContainedType");
      if (value && knownFaceplateTypes && !knownFaceplateTypes.has(value)) {
        located("missing_faceplate_type", `Faceplate type "${value}" is missing from the destination library.`, { property: "ContainedType", value });
      }
    }
    checkDynamics(item.data, located, item.skippedGroup?.name);
  }
}

export function checkScreenImport(
  files: { source: string; textLibrary?: string },
  options: ScreenImportOptions = {},
): ScreenEditDiagnostic[] {
  const result: ScreenEditDiagnostic[] = [];
  const selected = options.screen ?? undefined;
  const report = reporter(result, selected === undefined ? {} : { screen: selected });
  const document = read(files.source, report, "invalid_screen_import_source");
  if (!document) return result;
  const mapping = mappingAt(document, "Screens");
  const screens = entries(mapping).filter(([name, data]) =>
    (selected === undefined || name === selected) && scalarAt(data, "ObjectType") === "HmiScreen");
  if (mapping?.items.length !== 1 || screens.length !== 1) {
    report("invalid_screen_import_source", "The package must contain exactly one matching HmiScreen mapping.");
    return result;
  }
  for (const [name, screen] of screens) checkOneScreen(name, screen, options, result);
  return result;
}

export function checkScriptImport(source: string, retainedFiles: readonly string[]): ScreenEditDiagnostic[] {
  const result: ScreenEditDiagnostic[] = [];
  const report = reporter(result);
  const document = read(source, report, "invalid_script_import_source");
  if (!document) return result;
  const scripts = mappingAt(document, "ScriptModules");
  if (!scripts || !scripts.items.length || scripts.items.length !== entries(scripts).length) {
    report("invalid_script_import_source", "A global script source needs named ScriptModules mappings.");
  } else {
    checkScriptReferences(scripts, (item) => reporter(result, { item }), new Set(retainedFiles));
  }
  return result;
}

const TAG_GROUPS = ["SimpleTags", "StructureTags", "ArrayTags"];

function checkTagGroups(data: YAMLMap, report: Diagnostics): boolean {
  let hasGroup = false;
  for (const name of TAG_GROUPS) {
    if (!data.has(name)) continue;
    hasGroup = true;
    const tags = mappingAt(data, name);
    if (!tags || tags.items.length !== entries(tags).length) {
      report("invalid_tag_table_source", `"${name}" needs named tag mappings.`, { property: name });
    }
  }
  return hasGroup;
}

export function checkTagTableImport(source: string): ScreenEditDiagnostic[] {
  const result: ScreenEditDiagnostic[] = [];
  const report = reporter(result);
  const document = read(source, report, "invalid_tag_table_source");
  if (!document) return result;
  if (document.has("TagTables")) {
    const tables = mappingAt(document, "TagTables");
    const named = entries(tables);
    if (!tables || !named.length || tables.items.length !== named.length) {
      report("invalid_tag_table_source", "A TagTables section needs named table mappings.");
    }
    for (const [item, table] of named) checkTagGroups(table, reporter(result, { item }));
  } else if (!checkTagGroups(document, report)) {
    report("invalid_tag_table_source", "No tag table or supported SIMATIC SD tag group was found.");
  }
  return result;
}
