import type { BundleListsIndex } from "../../bundle";
import { integerValue, numberValue } from "./scalarValues";

type ListKind = "text" | "graphic";
type Match = number | "default" | "first";

export type ResourceListReference = string | number | { systemId?: number; objectId: number; elementId: number };

export type ResourceListResult =
  | { ok: true; value: string; matched: Match }
  | { ok: false; code: "missing-text-list" | "missing-graphic-list" | "unresolved-list-entry"; message: string };

interface Selection {
  value?: number | undefined;
  from?: number | undefined;
  to?: number | undefined;
}

interface List<T> {
  id?: number;
  objectId?: number;
  mode: "value" | "bit" | "bit-number";
  entries: readonly (T & Selection)[];
  default?: T;
}

const aliases = new WeakMap<object, { byId: ReadonlyMap<number, string | null>; byObject: ReadonlyMap<string, string> }>();

function findList<T>(lists: Readonly<Record<string, List<T> | undefined>>, reference: ResourceListReference) {
  let id: number;
  let objectId: number | undefined;
  if (typeof reference === "string") {
    const name = reference.replace(/^@Default\./i, "");
    if (Object.hasOwn(lists, name)) return lists[name];
    const match = /^(?:list-(?:(\d+)-)?)?(\d+)$/.exec(name);
    if (!match) return undefined;
    id = Number(match[2]);
    objectId = match[1] === undefined ? undefined : Number(match[1]);
  } else if (typeof reference === "number") {
    id = reference;
  } else {
    id = reference.elementId;
    objectId = reference.objectId;
  }
  if (!Number.isSafeInteger(id) || id < 0) return undefined;
  let lookup = aliases.get(lists);
  if (!lookup) {
    const byId = new Map<number, string | null>();
    const byObject = new Map<string, string>();
    for (const [key, list] of Object.entries(lists)) {
      if (list?.id === undefined) continue;
      byId.set(list.id, byId.has(list.id) ? null : key);
      if (list.objectId !== undefined) byObject.set(`${list.objectId}:${list.id}`, key);
    }
    lookup = { byId, byObject };
    aliases.set(lists, lookup);
  }
  const key = objectId === undefined ? lookup.byId.get(id) : lookup.byObject.get(`${objectId}:${id}`);
  return key == null ? undefined : lists[key];
}

function selector(mode: List<unknown>["mode"], value: unknown, kind: ListKind): bigint | number | undefined {
  const bits = integerValue(value);
  if (mode === "value") return bits ?? numberValue(value);
  if (bits === undefined) return undefined;
  if (mode === "bit") return bits === 0n || bits === 1n ? Number(bits) : undefined;
  const word = BigInt.asUintN(32, bits);
  if (word === 0n) return undefined;
  const lowestBit = word & -word;
  if (kind === "text" && lowestBit !== word) return undefined;
  return 31 - Math.clz32(Number(lowestBit));
}

function matches(needle: number | bigint, { value, from, to }: Selection, range: boolean) {
  if (value !== undefined) {
    return typeof needle === "bigint" ? Number.isInteger(value) && needle === BigInt(value) : needle === value;
  }
  return range && from !== undefined && to !== undefined && from <= needle && needle <= to;
}

function selectEntry<T>(list: List<T>, value: unknown, kind: ListKind): { entry: T; matched: Match } | undefined {
  const needle = selector(list.mode, value, kind);
  if (needle !== undefined) {
    const matched = list.entries.findIndex((entry) => matches(needle, entry, list.mode === "value"));
    const entry = list.entries[matched];
    if (entry !== undefined) return { entry, matched };
  }
  if (list.default !== undefined) return { entry: list.default, matched: "default" };
  const first = kind === "graphic" ? list.entries[0] : undefined;
  return first === undefined ? undefined : { entry: first, matched: "first" };
}

function localizedText(text: Readonly<Record<string, string | undefined>>, language: string) {
  const entries = Object.entries(text);
  const requested = language.toLowerCase();
  const primary = requested.split("-")[0];
  return entries.find(([culture]) => culture.toLowerCase() === requested)?.[1]
    ?? entries.find(([culture]) => culture.toLowerCase().split("-")[0] === primary)?.[1]
    ?? entries[0]?.[1];
}

export function resolveResourceList(
  index: BundleListsIndex | null | undefined,
  kind: ListKind,
  reference: ResourceListReference,
  value: unknown,
  language = "",
): ResourceListResult {
  const missing: ResourceListResult = {
    ok: false,
    code: kind === "text" ? "missing-text-list" : "missing-graphic-list",
    message: `The ${kind} list ${JSON.stringify(reference)} is unavailable.`,
  };
  if (!index) return missing;
  if (kind === "text") {
    const list = findList(index.textLists, reference);
    if (!list) return missing;
    const selected = selectEntry(list, value, kind);
    const text = selected && localizedText(selected.entry.text, language);
    if (selected && text !== undefined) return { ok: true, value: text, matched: selected.matched };
  } else {
    const list = findList(index.graphicLists, reference);
    if (!list) return missing;
    const selected = selectEntry(list, value, kind);
    if (selected) return { ok: true, value: selected.entry.graphic, matched: selected.matched };
  }
  return {
    ok: false,
    code: "unresolved-list-entry",
    message: `The ${kind} list ${JSON.stringify(reference)} has no matching entry or default.`,
  };
}
