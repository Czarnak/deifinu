import type { BundleTag, BundleTagTable } from "../../bundle/types";
import type { TagLookup, TagSample, TagValue } from "./evaluate";
import { integerValue, integerWidth, isRealType, isTextType, isUnsafeInteger, numberValue, scalarType } from "./scalarValues";
import { coerceTagInput, isCalendarType } from "./tagInput";

export function record(value: unknown): Readonly<Record<string, unknown>> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? value as Readonly<Record<string, unknown>> : undefined;
}

export function stringValue(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

export function deviceScope(path: string, marker: string): string | undefined {
  const segments = path.replaceAll("\\", "/").toLowerCase().split("/");
  if (segments[0] === "source") segments.shift();
  const end = segments.indexOf(marker);
  return end < 0 ? undefined : segments.slice(0, end).join("/");
}

export function createScreenTagLookup(tables: readonly BundleTagTable[]): (path: string) => TagLookup {
  const allTags = new Map<string, TagSample>();
  const globalDuplicates = new Set<string>();
  const devices = new Map<string, { tags: Map<string, TagSample>; duplicates: Set<string> }>();
  for (const table of tables) {
    const scope = deviceScope(table.path, "hmi tags");
    if (scope !== undefined && !devices.has(scope)) {
      devices.set(scope, { tags: new Map(), duplicates: new Set() });
    }
    const device = scope === undefined ? undefined : devices.get(scope);
    for (const tag of table.tags) {
      for (const sample of samples(tag)) {
        addUniqueSample(sample, allTags, globalDuplicates);
        if (device) addUniqueSample(sample, device.tags, device.duplicates);
      }
    }
  }
  const empty = new Map<string, TagSample>();
  return (path) => {
    const scope = deviceScope(path, "screens");
    if (scope === undefined || devices.size === 0) return allTags;
    return devices.get(scope)?.tags ?? empty;
  };
}

function addUniqueSample(sample: TagSample, output: Map<string, TagSample>, duplicates: Set<string>): void {
  if (duplicates.has(sample.name)) return;
  if (output.has(sample.name)) {
    output.delete(sample.name);
    duplicates.add(sample.name);
  } else {
    output.set(sample.name, sample);
  }
}

export function createFaceplateTagValues(
  rawTags: readonly unknown[], upstream?: TagLookup, aliases?: Readonly<Record<string, string>>,
): TagLookup {
  const output = new Map<string, TagSample>();
  const duplicates = new Set<string>();
  for (const rawTag of rawTags) {
    const tag = compiledTag(rawTag);
    if (!tag) continue;

    const alias = aliases && Object.hasOwn(aliases, tag.name) ? aliases[tag.name] : undefined;
    // A structured array element can be exported without its members. Its matching compiled
    // interface supplies the member types, while the parent bundle establishes the index exists.
    const untypedElement = alias !== undefined && /\[\d+\]$/.test(alias) && upstream?.get(alias)?.dataType === "Unknown";
    for (const sample of samples(tag, tag.name, untypedElement)) {
      const upstreamName = alias && alias + sample.name.slice(tag.name.length);
      const mapped = upstreamName ? upstream?.get(upstreamName) : undefined;
      if (mapped && (!untypedElement || mapped.dataType !== "Unknown")) {
        addUniqueSample({ ...mapped, name: sample.name }, output, duplicates);
      } else if (!alias || untypedElement) {
        addUniqueSample(sample, output, duplicates);
      }
    }
  }
  return output;
}

interface CapturedTag extends BundleTag {
  unsafeNumericStart?: number;
}

export function compiledTag(raw: unknown): CapturedTag | undefined {
  const tag = record(raw);
  const name = stringValue(tag?.name);
  const dataType = stringValue(tag?.dataType);
  if (!tag || !name || !dataType) return undefined;
  const children = Array.isArray(tag.member) ? tag.member : tag.member == null ? [] : [tag.member];
  const members = children.map(compiledTag).filter((child) => child !== undefined);
  const startValue = stringValue(tag.startValue) ?? stringValue(tag.initialValue);
  const numericStart = tag.startValue ?? tag.initialValue;
  const unsafeNumericStart = startValue === undefined && integerWidth(dataType) !== undefined && isUnsafeInteger(numericStart)
    ? numericStart : undefined;
  return { name, dataType, members, ...(startValue !== undefined && { startValue }),
    ...(unsafeNumericStart !== undefined && { unsafeNumericStart }) };
}

const arrayIndex = /^-?\d+(?:,-?\d+)*$/;
const bracketedArrayIndex = /^\[(-?\d+(?:,-?\d+)*)\]$/;

export function tagMemberKey(dataType: string, member: string): string {
  const key = member.replace(/^\./, "");
  return /array$/i.test(dataType) ? bracketedArrayIndex.exec(key)?.[1] ?? key : key;
}

export function tagMemberPath(parent: string, dataType: string, member: string): string {
  const key = tagMemberKey(dataType, member);
  return /array$/i.test(dataType) && arrayIndex.test(key) ? `${parent}[${key}]` : `${parent}.${key}`;
}

export function samples(tag: CapturedTag, name = tag.name, forceZero = false): readonly [TagSample, ...TagSample[]] {
  const members = tag.members.map((member) => {
    const key = tagMemberKey(tag.dataType, member.name);
    return { key, values: samples(member, tagMemberPath(name, tag.dataType, key), forceZero) };
  });
  const startValue = forceZero ? undefined : tag.startValue;
  const unsafeNumericStart = forceZero ? undefined : tag.unsafeNumericStart;
  // Keep the numeric representation so the evaluator can diagnose lost precision instead of inventing a zero.
  const value = members.length === 0 ? unsafeNumericStart ?? scalar(tag.dataType, startValue)
    : Object.fromEntries(members.map(({ key, values }) => [key, values[0].value]));
  const source = startValue === undefined && unsafeNumericStart === undefined ? "zero" : "start";
  return [
    { name, dataType: tag.dataType, source, value, ...(startValue !== undefined && { startValue }) },
    ...members.flatMap(({ values }) => values),
  ];
}

function scalar(dataType: string, startValue: string | undefined): TagValue {
  const type = scalarType(dataType);
  if (startValue === undefined) return isTextType(type) ? "" : type === "bool" ? false : 0;
  // Keep bad literals visible to diagnostics. A permissive numeric fallback
  // could turn a malformed start into a valid scalar on the next mirror reset.
  if (type === "bool" || type === "time" || type === "ltime" || isCalendarType(type)
    || integerWidth(type) !== undefined || isRealType(type) || isTextType(type)) {
    return coerceTagInput(type, startValue) ?? startValue;
  }
  // Types without a simulator input conversion can still supply binding values.
  const whole = integerValue(startValue);
  if (whole !== undefined && !Number.isSafeInteger(Number(whole))) return String(whole);
  return numberValue(startValue) ?? startValue;
}
