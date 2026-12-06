import type { BundleTagTable } from "../../bundle/types";
import type { RawProperties, RenderBindingInput, RenderDiagnostic, ResolvedRenderProperties } from "../normalize/types";
import { evaluateBinding, integerValue } from "./evaluate";
import type { Binding, BindingEvaluation, Converter, RangeRow, SingleBitRow, TagLookup } from "./evaluate";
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
    onRead: (ref: TagRef) => void): ResolvedRenderProperties;
}

interface CompiledProperty {
  property: string;
  binding: Binding;
}

function compileProperties({ raw, dialect, converters }: RenderBindingInput): readonly CompiledProperty[] {
  const compiled = dialect === "faceplate";
  const dynamics = record(compiled ? raw.dynamics : raw.Dynamics);
  return Object.entries(dynamics ?? {}).flatMap(([key, value]) => {
    const definition = record(value);
    if (!definition) return [];
    const name = compiled ? undefined : stringValue(definition.Property)?.replace(/^\./, "");
    const binding = readBinding(definition, converters, compiled);
    return binding ? [{ property: name || key, binding }] : [];
  });
}

function bindingCompiler() {
  const cache = new WeakMap<RenderBindingInput["raw"], readonly CompiledProperty[]>();
  return (input: RenderBindingInput) => {
    const existing = cache.get(input.raw);
    if (existing) return existing;
    const properties = compileProperties(input);
    cache.set(input.raw, properties);
    return properties;
  };
}

function resolveCompiled(properties: readonly CompiledProperty[], tags: TagLookup, live = false): ResolvedRenderProperties {
  if (!properties.length) return { overrides: {} };
  const overrides = new Map<string, unknown>();
  const results = new Map<string, BindingEvaluation>();
  const diagnostics: RenderDiagnostic[] = [];
  for (const { property, binding } of properties) {
    const result = evaluateBinding(binding, tags, live);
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
  const compile = bindingCompiler();
  return {
    store,
    resolve(input, instance, onRead) {
      const scope = instance?.scope ?? store.screenScope(input.sourcePath);
      return resolveCompiled(compile(input), { get(path) {
        const ref = store.resolve({ scope, path });
        onRead(ref);
        return store.read(ref);
      } }, true);
    },
  };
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

function readBinding(raw: RawProperties, converters: RawProperties, compiled: boolean): Binding | undefined {
  const type = stringValue(compiled ? raw.dynamicType : raw.ObjectType)?.replace(/^Hmi/, "");
  switch (type) {
    case "TagDynamic": {
      const tag = record(raw.tagDynamic);
      const indirect = raw.Indirect === true || raw.Indirect === 1 || /^(?:true|1)$/i.test(stringValue(raw.Indirect) ?? "");
      if (compiled ? tag?.isDirect === false : indirect) {
        return { kind: "unsupported", reason: "Indirect tag addressing is unavailable at rest." };
      }
      const name = stringValue(compiled ? record(tag?.tag)?.name : raw.Tag) ?? "";
      return readTagBinding(name, compiled ? raw.valueConverter : raw.ValueConverter, converters, compiled);
    }
    case "FlashingDynamic":
      return { kind: "flashing", first: compiled ? record(raw.flashingDynamic)?.value ?? raw.value : field(raw, "Value") };
    case "ExpressionDynamic":
      return { kind: "unsupported", reason: "Expression bindings keep their static value." };
    case "ResourceListDynamic":
      return { kind: "unsupported", reason: "Resource list bindings keep their static value." };
    case "PropertyLinkDynamic":
      // The drawing graph resolves interface links in the context of each faceplate instance.
      return undefined;
    default:
      return { kind: "unsupported", reason: `Unrecognized binding type ${type ?? "(unspecified)"}.` };
  }
}

function readTagBinding(name: string, value: unknown, converters: RawProperties, compiled: boolean): Binding {
  const ref = stringValue(value);
  const converter = compiled ? record(record(value)?.mappingTable)
    : ref ? record(Object.hasOwn(converters, ref) ? converters[ref] : undefined) : record(value);
  if (!converter && !compiled && ref) {
    return { kind: "unsupported", reason: `Value converter ${ref} is unavailable.` };
  }
  if (compiled ? record(value)?.expression : converter?.Expression) {
    return { kind: "unsupported", reason: "Expression converters keep their static value." };
  }
  const condition = stringValue(compiled ? converter?.conditionType : converter?.ConditionType)?.toLowerCase();
  if (!converter || !condition || condition === "undefined" || condition === "none") return { kind: "tag", name };

  const parsed = readConverter(condition, converter, compiled);
  return parsed ? { kind: "tag", name, converter: parsed }
    : { kind: "unsupported", reason: `Unsupported or malformed value converter ${condition}.` };
}

function readConverter(condition: string, converter: RawProperties, compiled: boolean): Converter | undefined {
  const otherwise = compiled ? converter.defaultValue : field(converter, "Default");
  const entries = compiled ? converter.mappingEntry : converter.Entries;
  const rows: readonly unknown[] = Array.isArray(entries) ? entries :
    compiled ? entries == null ? [] : [entries] : Object.values(record(entries) ?? {});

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
  return { value, ...(from !== undefined && { from }), ...(to !== undefined && { to }) };
}

function rangeBound(value: unknown): RangeRow["from"] {
  return typeof value === "number" || typeof value === "string" || typeof value === "boolean" ? value : undefined;
}

function readSingleBit(row: RawProperties | undefined, compiled: boolean): SingleBitRow | undefined {
  if (!row) return undefined;
  const value = compiled ? row.value : field(row, "Value");
  if (compiled) {
    const mask = integerValue(row.relevant);
    const condition = integerValue(row.condition);
    return mask !== undefined && mask > 0n && mask < (1n << 64n) && (mask & (mask - 1n)) === 0n
        && (condition === 0n || condition === mask)
      ? { mask, condition, value } : undefined;
  }

  const pattern = /^b(x*)([01])(x*)$/i.exec(stringValue(row.ConditionPattern) ?? "");
  if (!pattern || pattern[0].length > 65) return undefined;
  const mask = 1n << BigInt(pattern[3]?.length ?? 0);
  return { mask, condition: pattern[2] === "1" ? mask : 0n, value };
}

function field(raw: RawProperties, name: string): unknown {
  if (Object.hasOwn(raw, name)) return raw[name];
  const typed = Object.entries(raw).find(([key]) => key.startsWith(`${name} AS `));
  if (!typed) return undefined;
  const [key, value] = typed;
  if (key === `${name} AS Bool` && typeof value === "string") {
    if (/^(?:true|1)$/i.test(value)) return true;
    if (/^(?:false|0)$/i.test(value)) return false;
  }
  return value;
}
