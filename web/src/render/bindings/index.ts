import type { BundleTagTable } from "../../bundle/types";
import type { RawProperties, RenderBindingInput, RenderDiagnostic, ResolvedRenderProperties } from "../normalize/types";
import { evaluateBinding, integerValue } from "./evaluate";
import type { Binding, BindingEvaluation, Converter, InterfaceValue, RangeRow, SingleBitRow, TagLookup } from "./evaluate";
import { bindingField as field } from "./bindingField";
import { readExpressionTable, readExpressionValue } from "./expressionBindings";
import { createExpressionTagResolver, expressionPropertyName } from "./expressionTags";
import type { FlashPhases } from "./flashClock";
import { flashPattern, rowFlash } from "./flashValues";
import { createFaceplateTagValues, createScreenTagLookup, record, stringValue } from "./tagValues";
import type { TagRef, TagStore } from "./tagStore";

export { evaluateBinding } from "./evaluate";
export type { Binding, BindingEvaluation, TagLookup, TagSample, TagValue } from "./evaluate";

export interface FaceplateTagContext {
  sourcePath: string;
  tagAliases: Readonly<Record<string, string>>;
  scope?: string;
}

export type AtRestResolver = (input: RenderBindingInput, instance?: FaceplateTagContext) => ResolvedRenderProperties;

export interface LiveResolver {
  readonly store: TagStore;
  resolve(input: RenderBindingInput, instance: FaceplateTagContext | undefined,
    onRead: (ref: TagRef) => void, readInterface?: ReadInterface, phases?: FlashPhases): ResolvedRenderProperties;
  readInterface(input: RenderBindingInput, upstreamScope: string, name: string, value: unknown,
    dataType: string | undefined, onRead: (ref: TagRef) => void): InterfaceValue | undefined;
}

export type ReadInterface = (name: string, onRead: (ref: TagRef) => void) => InterfaceValue | undefined;

interface CompiledProperty {
  property: string;
  binding: Binding;
}

function compileProperties({ raw, dialect, converters }: RenderBindingInput, live: boolean): readonly CompiledProperty[] {
  const compiled = dialect === "faceplate";
  const dynamics = record(compiled ? raw.dynamics : raw.Dynamics);
  return Object.entries(dynamics ?? {}).flatMap(([key, value]) => {
    const definition = record(value);
    if (!definition) return [];
    const name = compiled ? undefined : stringValue(definition.Property)?.replace(/^\./, "");
    const binding = readBinding(definition, converters, compiled, live);
    return binding ? [{ property: name || key, binding }] : [];
  });
}

function bindingCompiler(live = false) {
  const cache = new WeakMap<RenderBindingInput["raw"], readonly CompiledProperty[]>();
  return (input: RenderBindingInput) => {
    const existing = cache.get(input.raw);
    if (existing) return existing;
    const properties = compileProperties(input, live);
    cache.set(input.raw, properties);
    return properties;
  };
}

function resolveCompiled(properties: readonly CompiledProperty[], tags: TagLookup, live = false,
  readInterface?: (name: string) => InterfaceValue | undefined, phases?: FlashPhases): ResolvedRenderProperties &
    { results?: Readonly<Record<string, BindingEvaluation>> } {
  if (!properties.length) return { overrides: {} };
  const overrides = new Map<string, unknown>();
  const results = new Map<string, BindingEvaluation>();
  const diagnostics: RenderDiagnostic[] = [];
  for (const { property, binding } of properties) {
    const result = evaluateBinding(binding, tags, live, readInterface, phases);
    results.set(property, result);
    if (result.status === "resolved") overrides.set(property, result.value);
    else {
      overrides.delete(property);
      diagnostics.push({ code: result.code, message: result.message, property });
    }
  }
  return { overrides: Object.fromEntries(overrides), results: Object.fromEntries(results), diagnostics };
}

export function createLiveResolver(store: TagStore): LiveResolver {
  const compile = bindingCompiler(true);
  const expressionTags = new WeakMap<readonly unknown[], (reference: string) => string | undefined>();
  const interfaceBindings = new WeakMap<RawProperties, RawProperties>();
  const tagSample = (scope: string, path: string, onRead: (ref: TagRef) => void) => {
    const ref = store.resolve({ scope, path });
    onRead(ref);
    return store.read(ref);
  };
  const resolver: LiveResolver = {
    store,
    resolve(input, instance, onRead, readInterface, phases) {
      const scope = instance?.scope ?? store.screenScope(input.sourcePath);
      let tagPath: (reference: string) => string | undefined = (reference) => reference;
      if (input.localTags) {
        tagPath = expressionTags.get(input.localTags) ?? createExpressionTagResolver(input.localTags);
        expressionTags.set(input.localTags, tagPath);
      }
      const interfaceValue = readInterface && ((name: string) => readInterface(name, onRead));
      return resolveCompiled(compile(input), { get(reference) {
        const property = input.dialect === "faceplate" && expressionPropertyName(reference);
        if (property) {
          const sample = interfaceValue?.(property);
          if (!sample || !["boolean", "number", "string"].includes(typeof sample.value)) return undefined;
          return { name: property, dataType: sample.dataType ?? "", source: sample.tag?.source ?? "start",
            value: sample.value as boolean | number | string, ...(sample.tag?.ref && { ref: sample.tag.ref }) };
        }
        const path = tagPath(reference);
        return path === undefined ? undefined : tagSample(scope, path, onRead);
      } }, true, interfaceValue, phases);
    },
    readInterface(input, upstreamScope, name, value, dataType, onRead) {
      const custom = record(record(input.raw[".CustomProperties"])?.[`.${name}`]);
      if (custom && record(custom.Dynamics)) {
        const raw = interfaceBindings.get(custom) ?? { Dynamics: custom.Dynamics };
        interfaceBindings.set(custom, raw);
        const result = resolveCompiled(compile({ ...input, raw }), {
          get: (path) => tagSample(upstreamScope, path, onRead),
        }, true).results?.[name];
        if (result?.status === "resolved") {
          const tag = result.tag;
          return { value: result.value, ...(tag && { tag }), dataType: dataType ?? tag?.dataType ?? "" };
        }
        return undefined;
      }
      const direct = stringValue(record(value)?.tag);
      if (direct) {
        const tag = tagSample(upstreamScope, direct, onRead);
        return tag && { value: tag.value, tag, dataType: tag.dataType };
      }
      if (value != null) return { value, ...(dataType && { dataType }) };
      if (!dataType) return undefined;
      const defaultValue = /bool$/i.test(dataType) ? false : /(?:string|char)(?:\[\d+\])?$/i.test(dataType) ? "" : 0;
      return { value: defaultValue, dataType };
    },
  };
  return resolver;
}

export function createAtRestResolver(tables: readonly BundleTagTable[]): AtRestResolver {
  const compile = bindingCompiler();
  const screenTags = createScreenTagLookup(tables);
  const faceplateTags = new WeakMap<readonly unknown[], TagLookup>();
  const instanceTags = new WeakMap<FaceplateTagContext, WeakMap<readonly unknown[], TagLookup>>();
  const noLocalTags: readonly unknown[] = [];

  return (input, instance) => {
    const { dialect, sourcePath, localTags = noLocalTags } = input;
    const compiled = dialect === "faceplate";
    const properties = compile(input);
    if (!properties.length) return { overrides: {} };

    let tags = screenTags(sourcePath);
    if (compiled) {
      let cache = faceplateTags;
      if (instance) {
        cache = instanceTags.get(instance) ?? new WeakMap();
        instanceTags.set(instance, cache);
      }
      const cached = cache.get(localTags);
      tags = cached ?? createFaceplateTagValues(localTags, instance && screenTags(instance.sourcePath), instance?.tagAliases);
      if (!cached) cache.set(localTags, tags);
    }

    return resolveCompiled(properties, tags);
  };
}

function readBinding(raw: RawProperties, converters: RawProperties, compiled: boolean, live: boolean): Binding | undefined {
  const type = stringValue(compiled ? raw.dynamicType : raw.ObjectType)?.replace(/^Hmi/, "");
  switch (type) {
    case "TagDynamic": {
      const tag = record(raw.tagDynamic);
      const indirect = raw.Indirect === true || raw.Indirect === 1 || /^(?:true|1)$/i.test(stringValue(raw.Indirect) ?? "");
      if (compiled ? tag?.isDirect === false : indirect) {
        return { kind: "unsupported", reason: live ? "Indirect tag addressing is not supported."
          : "Indirect tag addressing is unavailable at rest." };
      }
      const name = stringValue(compiled ? record(tag?.tag)?.name : raw.Tag) ?? "";
      return readTagBinding(name, compiled ? raw.valueConverter : raw.ValueConverter, converters, compiled, live);
    }
    case "FlashingDynamic": {
      const definition = record(raw.flashingDynamic) ?? raw;
      const first = compiled ? definition.value : field(raw, "Value");
      if (!live) return { kind: "flashing", first };
      const condition = stringValue(compiled ? definition.condition : raw.FlashingCondition)?.toLowerCase();
      if (condition && condition !== "always") {
        return { kind: "unsupported", reason: "Flashing conditions that require a tag limit are not supported." };
      }
      const flash = compiled ? flashPattern(definition.rate, first, definition.alternateValue)
        : flashPattern(raw.FlashingRate, first, field(raw, "AlternateValue"));
      return flash ? { kind: "flashing", first, flash }
        : { kind: "unsupported", reason: "Flashing requires two values and a supported rate." };
    }
    case "ExpressionDynamic":
      return live ? expressionDefinition(raw, converters, compiled)
        : { kind: "unsupported", reason: "Expression bindings keep their static value." };
    case "ResourceListDynamic":
      return { kind: "unsupported", reason: "Resource list bindings keep their static value." };
    case "PropertyLinkDynamic": {
      if (!live) return undefined;
      const name = stringValue(record(record(raw.propertyLinkDynamic)?.optionalName)?.name) ?? "";
      const conversion = readTagBinding(name, raw.valueConverter, converters, compiled, true);
      return conversion.kind === "tag" ? { ...conversion, kind: "property-link" } : conversion;
    }
    case "ScriptDynamic":
      return { kind: "unsupported", reason: "Script dynamization is not run (M4)." };
    default:
      return { kind: "unsupported", reason: `Unrecognized binding type ${type ?? "(unspecified)"}.` };
  }
}

function mappingTable(value: unknown, converters: RawProperties, compiled: boolean): RawProperties | undefined {
  const ref = stringValue(value);
  return compiled ? record(record(value)?.mappingTable)
    : ref ? record(Object.hasOwn(converters, ref) ? converters[ref] : undefined) : record(value);
}

function expressionDefinition(raw: RawProperties, converters: RawProperties, compiled: boolean): Binding {
  const definition = compiled ? raw.valueConverter : raw.ValueConverter;
  const table = mappingTable(definition, converters, compiled);
  if (table) return readExpressionTable(converterRows(table, compiled),
    compiled ? table.defaultValue : field(table, "Default"), compiled);
  return readExpressionValue(compiled ? record(definition)?.expression ?? record(raw.expressionDynamic)?.expression
    : field(raw, "Expression"));
}

function readTagBinding(name: string, value: unknown, converters: RawProperties, compiled: boolean, live: boolean): Binding {
  const ref = stringValue(value);
  const converter = mappingTable(value, converters, compiled);
  if (!converter && !compiled && ref) {
    return { kind: "unsupported", reason: `Value converter ${ref} is unavailable.` };
  }
  const expression = compiled ? record(value)?.expression : converter?.Expression;
  if (expression != null) {
    return live ? readExpressionValue(expression) : { kind: "unsupported", reason: "Expression converters keep their static value." };
  }
  const condition = stringValue(compiled ? converter?.conditionType : converter?.ConditionType)?.toLowerCase();
  if (!converter || !condition || condition === "undefined" || condition === "none") return { kind: "tag", name };
  if (live && condition === "expression") {
    return readExpressionTable(converterRows(converter, compiled),
      compiled ? converter.defaultValue : field(converter, "Default"), compiled);
  }
  if (live && condition === "multiplebits") {
    return { kind: "unsupported", reason: "Multiple-bit converters are not supported." };
  }

  const parsed = readConverter(condition, converter, compiled);
  return parsed ? { kind: "tag", name, converter: parsed }
    : { kind: "unsupported", reason: `Unsupported or malformed value converter ${condition}.` };
}

function converterRows(converter: RawProperties, compiled: boolean): readonly unknown[] {
  const entries = compiled ? converter.mappingEntry : converter.Entries;
  return Array.isArray(entries) ? entries :
    compiled ? entries == null ? [] : [entries] : Object.values(record(entries) ?? {});
}

function readConverter(condition: string, converter: RawProperties, compiled: boolean): Converter | undefined {
  const otherwise = compiled ? converter.defaultValue : field(converter, "Default");
  const rows = converterRows(converter, compiled);

  if (condition === "range") {
    const ranges = rows.map((row) => readRange(record(row), compiled));
    if (ranges.every((row) => row !== undefined)) return { kind: "range", rows: ranges, otherwise };
  }
  if (condition === "singlebit") {
    const bits = rows.map((row) => readSingleBit(record(row), compiled));
    if (bits.every((row) => row !== undefined)) return { kind: "single-bit", rows: bits, otherwise };
  }
  return undefined;
}

function readRange(row: RawProperties | undefined, compiled: boolean): RangeRow | undefined {
  if (!row) return undefined;
  const value = compiled ? row.value : field(row, "Value");
  const mode = stringValue(compiled ? row.rangeType : row.RangeType)?.toLowerCase() ?? "range";
  if (!["range", "from", "to"].includes(mode)) return undefined;
  const from = mode !== "to" ? rangeBound(compiled ? row.from : field(row, "From")) : undefined;
  const to = mode !== "from" ? rangeBound(compiled ? row.to : field(row, "To")) : undefined;
  if ((mode !== "to" && from === undefined) || (mode !== "from" && to === undefined)) return undefined;
  const flash = rowFlash(row, compiled);
  return { value, ...(from !== undefined && { from }), ...(to !== undefined && { to }), ...(flash && { flash }) };
}

function rangeBound(value: unknown): RangeRow["from"] {
  return typeof value === "number" || typeof value === "string" || typeof value === "boolean" ? value : undefined;
}

function readSingleBit(row: RawProperties | undefined, compiled: boolean): SingleBitRow | undefined {
  if (!row) return undefined;
  const value = compiled ? row.value : field(row, "Value");
  const flash = rowFlash(row, compiled);
  if (compiled) {
    const mask = integerValue(row.relevant);
    const condition = integerValue(row.condition);
    return mask !== undefined && mask > 0n && mask < (1n << 64n) && (mask & (mask - 1n)) === 0n
        && (condition === 0n || condition === mask)
      ? { mask, condition, value, ...(flash && { flash }) } : undefined;
  }

  const pattern = /^b(x*)([01])(x*)$/i.exec(stringValue(row.ConditionPattern) ?? "");
  if (!pattern || pattern[0].length > 65) return undefined;
  const mask = 1n << BigInt(pattern[3]?.length ?? 0);
  return { mask, condition: pattern[2] === "1" ? mask : 0n, value, ...(flash && { flash }) };
}
