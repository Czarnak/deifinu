import { isMap, isScalar, isSeq, type YAMLMap } from "yaml";
import { parseColor } from "../render/normalize/values";
import { identity, localGeometry, rotate, screenGeometry } from "./projection/geometry";
import { decimal, mappingAt, parseSimaticMapping, scalar, scalarAt } from "./projection/yaml";
import { BoundHandler, ScriptBindings } from "./verifyScriptBindings";

export interface ScreenVerificationFiles {
  source: string;
  textLibrary?: string;
  fontLibrary?: string;
  eventModule?: string;
  triggerModule?: string;
  sourceStem?: string;
}

export interface ScreenVerificationDifference {
  code: string;
  path: string;
  message: string;
  item?: string;
  property?: string;
  language?: string;
  expected?: unknown;
  actual?: unknown;
}

export interface ScreenVerificationResult {
  screen?: string;
  equal: boolean;
  differences: ScreenVerificationDifference[];
}

type Side = "expected" | "actual";
type Kind = "property" | "binding" | "event";
type Atom = string | number | boolean | null;
type Value = Atom | Value[] | Map<string, Value> | Localized | BoundHandler;

class Localized {
  constructor(readonly kind: "text" | "font", readonly defaultLanguage: string | undefined,
    readonly values: Map<string, string>) {}
}

interface Owner {
  name: string;
  path: string;
  kind: "screen" | "layer" | "object";
  type: string;
  properties: Map<string, Value>;
  bindings: Map<string, Value>;
  events: Map<string, Value>;
  bounds: ReturnType<typeof localGeometry>;
  children: string[];
}

const moduleFields = [["VirtualEventModule", "eventModule"], ["VirtualTriggerModule", "triggerModule"]] as const;
const numbers = new Set([
  "Left", "Top", "Width", "Height", "Radius", "RadiusX", "RadiusY", "CenterX", "CenterY", "StartAngle", "EndAngle",
  "RotationAngle", "RotationCenterX", "RotationCenterY", "BorderWidth", "LineWidth", "Opacity", "Layer", "ZOrder",
  "Minimum", "Maximum", "MinimumValue", "MaximumValue", "CheckRangeHigh", "CheckRangeLow",
]);
const booleans = new Set([
  "Visible", "Enabled", "Indirect", "ShowFocusVisual", "UseDesign", "IsActive",
  "Enable", "IsSelected", "IsAlternateState", "ShowDate", "ShowSeconds", "ShowValue",
]);
const identifierFields = new Set([
  "Name", "Tag", "Source", "Property", "Screen", "ContainedType", "Graphic", "AlternateGraphic", "ResourceList", "ScriptFile",
]);
const ignoredMappings = new Set(["ObjectType", "Layers", "Items", "Dynamics", "EventHandlers", "ValueConverters", "ScriptModules"]);

function entries(map: YAMLMap | undefined): [string, unknown][] {
  return (map?.items ?? []).flatMap(({ key, value }) => {
    const name = scalar(key);
    return name === undefined ? [] : [[name, value]];
  });
}

function omittedLayer(owner: Owner): boolean {
  return owner.kind === "layer" && /^Layer_\d+$/u.test(owner.name) && owner.type === "HmiLayerPart" &&
    owner.properties.size === 0 && owner.bindings.size === 0 && owner.events.size === 0;
}

function canonical(files: ScreenVerificationFiles, side: Side, diagnostics: ScreenVerificationDifference[]) {
  const owners = new Map<string, Owner>();
  const modules = new Map<string, ScriptBindings>();
  function invalid(path: string, message: string) {
    diagnostics.push({ code: `${side}_verification_unavailable`, path, message });
  }
  function read(source: string, path: string): YAMLMap | undefined {
    try { return parseSimaticMapping(source); }
    catch (error) {
      if (!(error instanceof Error)) throw error;
      invalid(path, error.message);
      return undefined;
    }
  }

  const screens = entries(mappingAt(read(files.source, "Screens"), "Screens"));
  const [entry] = screens;
  if (screens.length !== 1 || !entry || !isMap(entry[1]) || scalarAt(entry[1], "ObjectType") !== "HmiScreen") {
    if (!diagnostics.some(({ code, path }) => code === `${side}_verification_unavailable` && path === "Screens")) {
      invalid("Screens", "Expected one named HmiScreen mapping.");
    }
    return undefined;
  }
  const screen = entry[1];
  const name = entry[0];
  const moduleFilename = (moduleName: string) => `${files.sourceStem ?? name}.screen.${moduleName}.hmi.js`;
  const converters = mappingAt(screen, "ValueConverters");
  const scriptDeclarations = mappingAt(screen, "ScriptModules");
  const libraries = new Map<string, { languages: string[]; fallback?: string; entries?: YAMLMap }>();
  for (const [prefix, kind, root, source] of [
    ["TextLibrary", "Text", "TextLibraries", files.textLibrary],
    ["FontLibrary", "FontDescription", "FontDescLibraries", files.fontLibrary],
  ] as const) {
    if (source == null) continue;
    const library = mappingAt(mappingAt(read(source, prefix), root), prefix);
    const languageList = library?.get("Languages", true);
    const languages = isSeq(languageList) ? languageList.items.map(scalar) : [];
    const libraryEntries = mappingAt(library, "Entries");
    if (!library || !libraryEntries || !languages.length || !languages.every((language): language is string => !!language)
        || new Set(languages).size !== languages.length) {
      invalid(prefix, `Cannot resolve ${kind} values without a valid language and entry list.`);
      continue;
    }
    const fallback = scalarAt(library, "DefaultLanguage");
    libraries.set(prefix, { languages, entries: libraryEntries, ...(fallback === undefined ? {} : { fallback }) });
  }

  for (const [moduleName, field] of moduleFields) {
    const source = files[field];
    const declaration = mappingAt(scriptDeclarations, moduleName);
    const file = declaration && scalarAt(declaration, "ScriptFile");
    if (scriptDeclarations?.has(moduleName) && file !== moduleFilename(moduleName)) {
      invalid(moduleName, `The ${moduleName} declaration does not reference its screen companion filename.`);
    }
    if (source == null) {
      if (scriptDeclarations?.has(moduleName)) invalid(moduleName, `The ${moduleName} companion is missing.`);
      continue;
    }
    try {
      modules.set(moduleName, new ScriptBindings(moduleName, source));
    } catch (error) {
      if (!(error instanceof SyntaxError) && !(error instanceof RangeError)) throw error;
      invalid(moduleName, `The ${moduleName} companion cannot be parsed as JavaScript.`);
    }
  }

  function localized(prefix: string, id: string, path: string): Localized | undefined {
    const library = libraries.get(prefix);
    const field = prefix === "TextLibrary" ? "Text" : "FontDescription";
    const list = mappingAt(library?.entries, id)?.get(field, true);
    const values = isSeq(list) ? list.items.map(scalar) : [];
    if (!library || values.length !== library.languages.length || !values.every((value): value is string => value !== undefined)) {
      invalid(path, `Cannot resolve ${prefix}.${id} to a value for every declared language.`);
      return undefined;
    }
    return new Localized(prefix === "TextLibrary" ? "text" : "font", library.fallback,
      new Map(library.languages.map((language, index) => [language, values[index]!])));
  }

  function normalized(node: unknown, field: string, path: string, parents: ReadonlySet<string> = new Set(), dataType?: string): Value {
    if (field === "Script") {
      const script = scalar(node);
      if (!script?.trim() || /^(?:null|~)$/iu.test(script)) {
        invalid(path, "Expected a script function reference.");
        return null;
      }
      const match = /^(VirtualEventModule|VirtualTriggerModule)\.(.+)$/u.exec(script);
      if (match) {
        const handler = modules.get(match[1]!)?.bind(match[2]!, path);
        if (!handler) invalid(path, `Cannot uniquely resolve the declared script function ${script}.`);
        return handler ?? script;
      }
      if (/^Virtual(?:Event|Trigger)Module\b/u.test(script.trim()))
        invalid(path, "The virtual module reference must name an exported function.");
      return script;
    }
    if (isMap(node)) {
      const type = scalarAt(node, "DataType");
      return new Map(entries(node).map(([key, child]) => [key, normalized(child, key, `${path}.${key}`, parents, type)]));
    }
    if (isSeq(node)) return node.items.map((item, index) => normalized(item, field, `${path}[${index}]`, parents, dataType));
    const value = scalar(node);
    if (value === undefined) {
      if (node != null && !isScalar(node)) invalid(path, "The property has an unsupported YAML value.");
      return null;
    }
    const libraryMatch = identifierFields.has(field) ? null : /^(TextLibrary|FontLibrary)\.(.+)$/u.exec(value);
    if (libraryMatch) return localized(libraryMatch[1]!, libraryMatch[2]!, path) ?? value;
    if (field === "ValueConverter") {
      const converter = mappingAt(converters, value);
      if (!converter || parents.has(value) || parents.size >= 100) {
        invalid(path, `Cannot resolve the value converter ${value}.`);
        return value;
      }
      return normalized(converter, field, path, new Set([...parents, value]));
    }
    if (field.endsWith("Color") || (field === "Value" && dataType === "Color")) return parseColor(value) ?? value;
    if (numbers.has(field)) return decimal(value) ?? value;
    if (booleans.has(field) && /^(?:true|false)$/iu.test(value)) return value.toLowerCase() === "true";
    return value;
  }

  function definitions(map: YAMLMap | undefined, field: string, path: string): Map<string, Value> {
    const grouped = new Map<string, Value[]>();
    const scripted = new Set<string>();
    for (const [key, raw] of entries(map)) {
      const label = isMap(raw) ? scalarAt(raw, field) ?? key : key;
      const values = grouped.get(label) ?? [];
      if (isMap(raw) && raw.has("Script")) scripted.add(label);
      if (values.length && scripted.has(label)) {
        invalid(`${path}.${label}`, "The same binding has multiple definitions involving a script.");
      }
      values.push(normalized(raw, key, `${path}.${label}`));
      grouped.set(label, values);
    }
    return new Map([...grouped].map(([key, values]) => [key, values.sort((a, b) => {
      const first = JSON.stringify(printable(a));
      const second = JSON.stringify(printable(b));
      return first === second ? 0 : first < second ? -1 : 1;
    })]));
  }

  function traverse(item: string, data: YAMLMap, kind: Owner["kind"], path: string) {
    const type = scalarAt(data, "ObjectType") ?? "";
    if (!type) invalid(path, "The object has no ObjectType.");
    if (type === "HmiGridContainer") invalid(path, "TIA exports responsive grid geometry but omits the grid layout.");
    const properties = new Map(entries(data)
      .filter(([key]) => !ignoredMappings.has(key))
      .map(([key, raw]) => [key, normalized(raw, key, `${path}.${key}`)]));
    if (type === "HmiGroup" && (properties.get("RotationAngle") ?? 0) === 0) {
      properties.delete("RotationAngle");
      if (properties.get("RotationCenterPlacement") === "AbsoluteFromCenter") properties.delete("RotationCenterPlacement");
    }
    if (kind === "layer" && /^Layer_\d+$/u.test(item)) {
      if (properties.get("Layer") === Number(item.slice(6))) properties.delete("Layer");
      if (properties.get("Visible") === true) properties.delete("Visible");
    }
    if (kind === "screen" && scriptDeclarations) {
      const declared = new Map<string, Value>();
      for (const [key, declaration] of entries(scriptDeclarations)) {
        const value = normalized(declaration, key, `${path}.ScriptModules.${key}`);
        if (value instanceof Map && moduleFields.some(([known]) => known === key)) {
          // TIA can materialize a trigger module with no statements when importing an event handler.
          if (key === "VirtualTriggerModule" && modules.get(key)?.empty && value.size === 2 &&
              value.get("ObjectType") === "HmiScriptModule" && value.get("ScriptFile") === moduleFilename(key)) continue;
          // The filename is checked above. Compare a materialized module's content below.
          value.delete("ScriptFile");
        }
        declared.set(key, value);
      }
      if (declared.size) properties.set("ScriptModules", declared);
    }
    const dynamics = mappingAt(data, "Dynamics");
    const handlers = mappingAt(data, "EventHandlers");
    if ((data.has("Dynamics") && !dynamics) || (data.has("EventHandlers") && !handlers))
      invalid(path, "The object has malformed dynamics or event handlers.");
    if (owners.has(path)) {
      invalid(path, "More than one object has the same path.");
      return;
    }
    const local = kind === "object" ? localGeometry(data, type) : null;
    const bounds = local ? screenGeometry(local, rotate(identity, data, local)) : null;
    const childrenPaths: string[] = [];
    owners.set(path, { name: item, path, kind, type, properties, bounds, children: childrenPaths,
      bindings: definitions(dynamics, "Property", `${path}.Dynamics`),
      events: definitions(handlers, "EventName", `${path}.EventHandlers`) });
    const collection = kind === "screen" ? "Layers" : "Items";
    const children = mappingAt(data, collection);
    if (data.has(collection) && !children) invalid(path, `The ${collection} section is malformed.`);
    for (const [key, raw] of entries(children)) {
      const childPath = `${path}.${collection}.${key}`;
      if (!isMap(raw)) invalid(childPath, "Expected a named object mapping.");
      else {
        if (collection === "Items") childrenPaths.push(childPath);
        traverse(key, raw, kind === "screen" ? "layer" : "object", childPath);
      }
    }
  }

  traverse(name, screen, "screen", "Screen");
  const moduleContext = new Map<string, string>();
  for (const [key, module] of modules) {
    try {
      const shape = module.compareContext();
      if (shape !== undefined) moduleContext.set(key, shape);
    } catch (error) {
      if (!(error instanceof RangeError)) throw error;
      invalid(key, "The module is too deeply nested to compare.");
    }
  }
  return { name, owners, moduleContext };
}

function union<T>(left: Map<string, T>, right: Map<string, T>): string[] {
  return [...new Set([...left.keys(), ...right.keys()])].sort();
}

function printable(value: Value | undefined): unknown {
  if (value instanceof BoundHandler) return value.binding;
  if (value instanceof Map) return Object.fromEntries([...value.keys()].sort().map((key) => [key, printable(value.get(key))]));
  if (value instanceof Localized) return { defaultLanguage: value.defaultLanguage, values: printable(value.values) };
  if (Array.isArray(value)) return value.map(printable);
  return value;
}

function differenceType(before: unknown, after: unknown): "missing" | "added" | "changed" {
  return after === undefined ? "missing" : before === undefined ? "added" : "changed";
}

/** Preflight the expected package before an import, without fabricating a readback. */
export function validateExpectedScreen(expected: ScreenVerificationFiles): ScreenVerificationResult {
  const differences: ScreenVerificationDifference[] = [];
  const screen = canonical(expected, "expected", differences)?.name;
  return { ...(screen === undefined ? {} : { screen }), equal: !differences.length, differences };
}

export function verifyScreenRequest(input: string): string {
  const { expected, actual, expectedOnly } = JSON.parse(input) as {
    expected: ScreenVerificationFiles; actual?: ScreenVerificationFiles | null; expectedOnly?: boolean;
  };
  return JSON.stringify(expectedOnly === true
    ? validateExpectedScreen(expected)
    : verifyScreenImport(expected, actual ?? null));
}

export function verifyScreenImport(expected: ScreenVerificationFiles, actual: ScreenVerificationFiles | null): ScreenVerificationResult {
  const differences: ScreenVerificationDifference[] = [];
  const before = canonical(expected, "expected", differences);
  const screen = before?.name;
  const finish = (): ScreenVerificationResult => ({ ...(screen === undefined ? {} : { screen }), equal: !differences.length, differences });
  if (!actual) {
    differences.push({ code: "screen_missing", path: "Screen", message: "The expected screen is absent from the fresh export." });
    return finish();
  }
  const after = canonical(actual, "actual", differences);
  if (!before || !after) return finish();
  if (before.name !== after.name) differences.push({ code: "screen_identity_changed", path: "Screen", message: "The screen name changed.", expected: before.name, actual: after.name });

  for (const path of union(before.owners, after.owners)) {
    const earlier = before.owners.get(path);
    const current = after.owners.get(path);
    if (!earlier || !current) {
      const owner = earlier ?? current!;
      if (!omittedLayer(owner)) {
        const type = differenceType(earlier, current);
        differences.push({ code: `${owner.kind}_${type}`, path, item: owner.name,
          message: `${owner.kind === "layer" ? "Layer" : "Object"} ${owner.name} is ${type}.`,
          ...(earlier ? { expected: earlier.type } : {}), ...(current ? { actual: current.type } : {}) });
      }
      continue;
    }
    if (earlier.type !== current.type) differences.push({ code: "object_type_changed", path, item: earlier.name,
      message: "The object type changed.", expected: earlier.type, actual: current.type });
    compareStacking(earlier, current, before.owners, after.owners, differences);
    for (const [kind, beforeEntries, afterEntries] of [
      ["property", earlier.properties, current.properties], ["binding", earlier.bindings, current.bindings], ["event", earlier.events, current.events],
    ] as const) {
      for (const field of union(beforeEntries, afterEntries)) {
        const category = kind === "property" ? "" : kind === "binding" ? ".Dynamics" : ".EventHandlers";
        compare(beforeEntries.get(field), afterEntries.get(field), kind, `${path}${category}.${field}`, earlier.name, field);
      }
    }
  }
  for (const module of union(before.moduleContext, after.moduleContext)) {
    const prior = before.moduleContext.get(module);
    const received = after.moduleContext.get(module);
    if (prior !== received) differences.push({ code: `script_module_${differenceType(prior, received)}`, path: module,
      message: "The JavaScript outside the compared handlers changed." });
  }
  return finish();

  function compare(left: Value | undefined, right: Value | undefined, kind: Kind, path: string, item: string, property: string): void {
    if (left instanceof BoundHandler || right instanceof BoundHandler) {
      if (!(left instanceof BoundHandler && right instanceof BoundHandler && left.shape === right.shape))
        report(printable(left), printable(right), kind, path, item, property);
      return;
    }
    if (left instanceof Localized || right instanceof Localized) {
      const localizedLeft = left instanceof Localized ? left : undefined;
      const localizedRight = right instanceof Localized ? right : undefined;
      const category = (localizedLeft ?? localizedRight)!.kind;
      const leftValues = localizedLeft?.values ?? new Map<string, string>();
      const rightValues = localizedRight?.values ?? new Map<string, string>();
      for (const language of union(leftValues, rightValues)) {
        const previous = leftValues.get(language);
        const next = rightValues.get(language);
        if (previous !== next) report(previous, next, category, path, item, property, language);
      }
      if (localizedLeft && localizedRight && localizedLeft.defaultLanguage !== localizedRight.defaultLanguage)
        report(localizedLeft.defaultLanguage, localizedRight.defaultLanguage, category, `${path}.DefaultLanguage`, item, property);
      if (localizedLeft && localizedRight && localizedLeft.kind !== localizedRight.kind)
        report(localizedLeft.kind, localizedRight.kind, "property", path, item, property);
      return;
    }
    if (left instanceof Map && right instanceof Map) {
      for (const field of union(left, right)) {
        const category = kind === "property" && field === "Tag" ? "binding" : kind;
        compare(left.get(field), right.get(field), category, `${path}.${field}`, item, property);
      }
      return;
    }
    if (Array.isArray(left) && Array.isArray(right) && left.length === right.length) {
      for (const [index, value] of left.entries()) compare(value, right[index], kind, `${path}[${index}]`, item, property);
      return;
    }
    const a = printable(left);
    const b = printable(right);
    if (JSON.stringify(a) !== JSON.stringify(b)) report(a, b, kind, path, item, property);
  }

  function report(left: unknown, right: unknown, kind: Kind | "text" | "font", path: string, item: string, property: string, language?: string): void {
    const type = differenceType(left, right);
    // Do not dump script ASTs into diagnostics. The event or trigger property location identifies the change.
    const script = kind === "event" || path.endsWith(".Script");
    differences.push({ code: `${kind}_${type}`, path, item, property,
      message: `${kind[0]!.toUpperCase()}${kind.slice(1)} ${property}${language ? ` (${language})` : ""} is ${type}.`,
      ...(language === undefined ? {} : { language }),
      ...(script || left === undefined ? {} : { expected: left }), ...(script || right === undefined ? {} : { actual: right }) });
  }
}

function compareStacking(earlier: Owner, current: Owner, before: Map<string, Owner>, after: Map<string, Owner>,
  differences: ScreenVerificationDifference[]): void {
  const positions = new Map(current.children.map((path, index) => [path, index]));
  const common = earlier.children.filter((path) => positions.has(path));
  if (common.every((path, index) => index === 0 || positions.get(path)! > positions.get(common[index - 1]!)!)) return;

  const overlaps = (a: Owner["bounds"], b: Owner["bounds"]): boolean => Boolean(a && b &&
    a.width > 0 && a.height > 0 && b.width > 0 && b.height > 0 &&
    a.x < b.x + b.width && b.x < a.x + a.width && a.y < b.y + b.height && b.y < a.y + a.height);
  let pairs = 0;
  for (const [index, path] of common.entries()) {
    const first = before.get(path)!;
    for (let nextIndex = index + 1; nextIndex < common.length; nextIndex++) {
      const next = common[nextIndex]!;
      if (++pairs > 200_000) {
        differences.push({ code: "stacking_order_unverified", path: earlier.path, item: earlier.name,
          message: "Too many reordered siblings to verify their overlapping bounds." });
        return;
      }
      if (positions.get(path)! < positions.get(next)!) continue;
      const second = before.get(next)!;
      if (!overlaps(first.bounds, second.bounds) && !overlaps(after.get(path)!.bounds, after.get(next)!.bounds)) continue;
      differences.push({ code: "stacking_order_changed", path: earlier.path, item: first.name,
        message: `The front-to-back order of overlapping siblings ${first.name} and ${second.name} changed.`,
        expected: [first.name, second.name], actual: [second.name, first.name] });
      break;
    }
  }
}
