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

const aliases = new WeakMap<object, {
  byId: ReadonlyMap<number, string | null>;
  byObject: ReadonlyMap<string, string | null>;
}>();
const blockedIdsByArray = new WeakMap<readonly number[], ReadonlySet<number>>();

function addAlias<K>(map: Map<K, string | null>, id: K, name: string) {
  map.set(id, map.has(id) ? null : name);
}

function validId(id: number) {
  return Number.isInteger(id) && id >= 0 && id <= 0x7fff_ffff;
}

function findList<T>(
  lists: Readonly<Record<string, List<T> | undefined>>,
  reference: ResourceListReference,
  blockedIds: readonly number[] | undefined,
) {
  let name: string | undefined;
  let exact: List<T> | undefined;
  let id: number | undefined;
  let objectId: number | undefined;
  if (typeof reference === "string") {
    name = reference.replace(/^@Default\./i, "");
    exact = Object.hasOwn(lists, name) ? lists[name] : undefined;
    const match = /^(?:list-(?:(\d+)-)?)?(\d+)$/.exec(name);
    if (match) {
      id = Number(match[2]);
      objectId = match[1] === undefined ? undefined : Number(match[1]);
    }
  } else if (typeof reference === "number") {
    id = reference;
  } else {
    id = reference.elementId;
    objectId = reference.objectId;
  }
  if (!exact && id === undefined) return undefined;
  if (id !== undefined && objectId === undefined && blockedIds?.length) {
    let blocked = blockedIdsByArray.get(blockedIds);
    if (!blocked) {
      blocked = new Set(blockedIds);
      blockedIdsByArray.set(blockedIds, blocked);
    }
    if (blocked.has(id)) return undefined;
  }
  let lookup = aliases.get(lists);
  if (!lookup) {
    const byId = new Map<number, string | null>();
    const byObject = new Map<string, string | null>();
    for (const [key, list] of Object.entries(lists)) {
      if (list?.id === undefined) continue;
      addAlias(byId, list.id, key);
      if (list.objectId !== undefined) addAlias(byObject, `${list.objectId}:${list.id}`, key);
    }
    lookup = { byId, byObject };
    aliases.set(lists, lookup);
  }
  if (exact?.objectId !== undefined && lookup.byObject.get(`${exact.objectId}:${exact.id}`) === null) {
    return undefined;
  }
  let key: string | null | undefined;
  if (id !== undefined && validId(id) && (objectId === undefined || validId(objectId))) {
    key = objectId === undefined ? lookup.byId.get(id) : lookup.byObject.get(`${objectId}:${id}`);
  }
  if (key === null || (exact && key !== undefined && key !== name)) return undefined;
  return key === undefined ? exact : lists[key];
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
    const list = findList(index.textLists, reference, index.blockedTextIds);
    if (!list) return missing;
    const selected = selectEntry(list, value, kind);
    const text = selected && localizedText(selected.entry.text, language);
    if (selected && text !== undefined) return { ok: true, value: text, matched: selected.matched };
  } else {
    const list = findList(index.graphicLists, reference, index.blockedGraphicIds);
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
