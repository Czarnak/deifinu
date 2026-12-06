import type { BundleTag, BundleTagTable } from "../../bundle/types";
import type { TagSample, TagValue } from "./evaluate";
import { languageId } from "./languageId";
import { coerceTagInput } from "./tagInput";
import type { ScalarTagValue } from "./tagInput";
import { compiledTag, deviceScope, record, samples, tagMemberPath } from "./tagValues";

export { tagMemberPath } from "./tagValues";

export interface TagRef {
  readonly scope: string;
  readonly path: string;
}

export interface StoreTagSample extends Omit<TagSample, "source"> {
  ref: TagRef;
  source: "start" | "zero" | "simulated";
}

export type WriteSource = "you" | "scenario" | "io-field" | "script";
export type WriteResult = { ok: true } | { ok: false; error: string };

export interface TagWrite {
  readonly time: number;
  readonly ref: TagRef;
  readonly oldValue: TagValue;
  readonly newValue: TagValue;
  readonly source: WriteSource;
}

interface Entry {
  ref: TagRef;
  sample: TagSample;
  parent: Entry | undefined;
  depth: number;
  children: Map<string, Entry>;
  start: TagValue;
  current: TagValue;
}

interface InstanceScope {
  upstream: string;
  aliases: Readonly<Record<string, string>>;
}

type Subscriptions = (changed: readonly TagRef[]) => void;
type Entries = Map<string, Entry | undefined>;

const BUNDLE_SCOPE = "";
const SYSTEM_SCOPE = "\0system";
const CURRENT_LANGUAGE = "@CurrentLanguage";
const USER_NAME = "@UserName";
const ok: WriteResult = { ok: true };

export function tagRefKey({ scope, path }: TagRef): string {
  return JSON.stringify([scope, path]);
}

function entryFor(ref: TagRef, sample: TagSample, parent?: Entry): Entry {
  return {
    ref, sample, parent, depth: parent ? parent.depth + 1 : 0, children: new Map(),
    start: sample.value, current: sample.value,
  };
}

function addTree(entries: Entries, scope: string, tag: BundleTag, path = tag.name, parent?: Entry): Entry {
  const treeSamples = new Map(samples(tag, path).map((sample) => [sample.name, sample]));
  function add(member: BundleTag, name: string, owner: Entry | undefined): Entry {
    const entry = entryFor({ scope, path: name }, treeSamples.get(name)!, owner);
    entries.set(name, entries.has(name) ? undefined : entry);
    for (const child of member.members) {
      const key = child.name.replace(/^\./, "");
      entry.children.set(key, add(child, tagMemberPath(name, member.dataType, key), entry));
    }
    return entry;
  }
  return add(tag, path, parent);
}

function objectValue(entry: Entry, kind: "start" | "current"): TagValue {
  return Object.fromEntries([...entry.children].map(([key, child]) => [key, child[kind]]));
}

function refreshValue(entry: Entry): void {
  entry.current = [...entry.children.values()].every((child) => child.current === child.start)
    ? entry.start : objectValue(entry, "current");
}

function planWrite(entry: Entry, rawValue: unknown, writes: Map<Entry, ScalarTagValue>): WriteResult {
  if (entry.children.size > 0) {
    const members = record(rawValue);
    if (!members) return { ok: false, error: `${entry.ref.path} requires values keyed by member name or index.` };
    for (const [member, value] of Object.entries(members)) {
      const child = entry.children.get(member);
      if (!child) return { ok: false, error: `${entry.ref.path} has no member ${member}.` };
      const result = planWrite(child, value, writes);
      if (!result.ok) return result;
    }
    return ok;
  }
  const value = coerceTagInput(entry.sample.dataType, rawValue);
  if (value === undefined) {
    return { ok: false, error: `${entry.ref.path} requires a valid ${entry.sample.dataType.replace(/^ChromDataType_/i, "")} value.` };
  }
  writes.set(entry, value);
  return ok;
}

function planReset(entry: Entry, writes: Map<Entry, TagValue>): void {
  if (entry.current === entry.start) return;
  if (entry.children.size === 0) writes.set(entry, entry.start);
  else for (const child of entry.children.values()) planReset(child, writes);
}

function findAlias(path: string, aliases: Readonly<Record<string, string>>): string | undefined {
  if (Object.hasOwn(aliases, path)) return aliases[path];
  for (let i = path.length - 1; i > 0; i--) {
    if (path[i] !== "." && path[i] !== "[") continue;
    const prefix = path.slice(0, i);
    if (Object.hasOwn(aliases, prefix)) return aliases[prefix] + path.slice(i);
  }
}

function systemPath(path: string): string | undefined {
  if (!path.startsWith("@")) return undefined;
  const key = path.toLowerCase();
  if (key === "@currentlanguage") return CURRENT_LANGUAGE;
  if (key === "@username") return USER_NAME;
}

export class TagStore {
  private readonly scopes = new Map<string, Entries>();
  private readonly global = new Map<string, Entry | undefined>();
  private readonly instances = new Map<string, InstanceScope>();
  private readonly modified = new Map<Entry, ScalarTagValue>();
  private readonly listeners = new Set<Subscriptions>();
  private readonly logEntries: TagWrite[] = [];
  private version = 0;
  private culture: string;
  private readonly hasDeviceScopes: boolean;

  constructor(tables: readonly BundleTagTable[], language = "en-US") {
    this.culture = language;
    for (const table of tables) {
      const scope = this.tableScope(table.path);
      const entries = this.scopes.get(scope) ?? new Map<string, Entry | undefined>();
      this.scopes.set(scope, entries);
      for (const tag of table.tags) addTree(entries, scope, tag);
    }
    this.hasDeviceScopes = [...this.scopes.keys()].some((scope) => scope !== BUNDLE_SCOPE);
    for (const entries of this.scopes.values()) {
      for (const [path, entry] of entries) this.global.set(path, this.global.has(path) ? undefined : entry);
    }

    const system = new Map<string, Entry | undefined>();
    addTree(system, SYSTEM_SCOPE, { name: CURRENT_LANGUAGE, dataType: "DInt", members: [], startValue: String(languageId(language)) });
    addTree(system, SYSTEM_SCOPE, { name: USER_NAME, dataType: "String", members: [] });
    this.scopes.set(SYSTEM_SCOPE, system);
  }

  get language(): string { return this.culture; }
  get log(): readonly TagWrite[] { return this.logEntries; }
  get revision(): number { return this.version; }
  readonly getSnapshot = (): number => this.version;

  readonly subscribe = (listener: Subscriptions): (() => void) => {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  };

  screenScope(sourcePath: string): string {
    return this.hasDeviceScopes ? deviceScope(sourcePath, "screens") ?? BUNDLE_SCOPE : BUNDLE_SCOPE;
  }

  tableScope(sourcePath: string): string {
    return deviceScope(sourcePath, "hmi tags") ?? BUNDLE_SCOPE;
  }

  registerInstance(
    scope: string, localTags: readonly unknown[], upstream: string, aliases: Readonly<Record<string, string>> = {},
  ): void {
    if (this.scopes.has(scope)) return;
    const entries = new Map<string, Entry | undefined>();
    this.scopes.set(scope, entries);
    this.instances.set(scope, { upstream, aliases });

    for (const rawTag of localTags) {
      const tag = compiledTag(rawTag);
      if (!tag) continue;
      const ref = this.resolve({ scope, path: tag.name });
      if (ref.scope === scope) addTree(entries, scope, tag);
      else this.completeArrayMember(ref, tag);
    }
  }

  resolve(ref: TagRef): TagRef {
    let resolved = ref;
    for (let remaining = this.instances.size; remaining >= 0; remaining--) {
      const system = systemPath(resolved.path);
      if (system) return { scope: SYSTEM_SCOPE, path: system };
      const instance = this.instances.get(resolved.scope);
      const path = instance && findAlias(resolved.path, instance.aliases);
      if (instance && path !== undefined && path.length > 0 && instance.upstream !== resolved.scope) {
        resolved = { scope: instance.upstream, path };
      } else {
        return resolved.scope === BUNDLE_SCOPE ? this.global.get(resolved.path)?.ref ?? resolved : resolved;
      }
    }
    return ref;
  }

  read(ref: TagRef): StoreTagSample | undefined {
    const entry = this.entry(this.resolve(ref));
    return entry && {
      ...entry.sample,
      ref: entry.ref,
      name: ref.path,
      value: entry.current,
      source: entry.current === entry.start ? entry.sample.source : "simulated",
    };
  }

  write(ref: TagRef, value: unknown, source: WriteSource = "you"): WriteResult {
    const writes = new Map<Entry, ScalarTagValue>();
    const result = this.prepareWrite(ref, value, writes);
    if (result.ok) this.update(writes, source);
    return result;
  }

  applyScenario(scope: string, values: Readonly<Record<string, ScalarTagValue>>): WriteResult {
    const overrides = new Map<Entry, ScalarTagValue>();
    for (const [path, value] of Object.entries(values)) {
      const result = this.prepareWrite({ scope, path }, value, overrides);
      if (!result.ok) return result;
    }
    const writes = new Map<Entry, TagValue>();
    for (const entry of this.modified.keys()) {
      if (this.scenarioIncludes(scope, entry)) writes.set(entry, entry.start);
    }
    for (const [entry, value] of overrides) writes.set(entry, value);
    this.update(writes, "scenario");
    return ok;
  }

  scenarioValues(scope: string): Readonly<Record<string, ScalarTagValue>> {
    return Object.fromEntries([...this.modified].filter(([entry]) => this.scenarioIncludes(scope, entry))
      .map(([entry, value]) => [entry.ref.path, value]));
  }

  reset(ref?: TagRef): void {
    const writes = new Map<Entry, TagValue>();
    if (ref) {
      const entry = this.entry(this.resolve(ref));
      if (entry) planReset(entry, writes);
    } else {
      for (const entry of this.modified.keys()) writes.set(entry, entry.start);
    }
    this.update(writes, "you");
  }

  setLanguage(culture: string): void {
    if (this.culture === culture) return;
    this.culture = culture;
    const ref = { scope: SYSTEM_SCOPE, path: CURRENT_LANGUAGE };
    const entry = this.entry(ref)!;
    const value = languageId(culture);
    entry.sample = { ...entry.sample, value, startValue: String(value) };
    entry.start = value;
    entry.current = value;
    this.notify([ref]);
  }

  private entry(ref: TagRef): Entry | undefined {
    return this.scopes.get(ref.scope)?.get(ref.path);
  }

  private scenarioIncludes(scope: string, entry: Entry): boolean {
    return entry.ref.scope === SYSTEM_SCOPE || entry.ref.scope === scope
      || scope === BUNDLE_SCOPE && this.global.get(entry.ref.path) === entry;
  }

  private prepareWrite(ref: TagRef, value: unknown, writes: Map<Entry, ScalarTagValue>): WriteResult {
    const resolved = this.resolve(ref);
    if (resolved.scope === SYSTEM_SCOPE && resolved.path === CURRENT_LANGUAGE) {
      return { ok: false, error: "Change @CurrentLanguage using the language selector." };
    }
    const entry = this.entry(resolved);
    return entry ? planWrite(entry, value, writes) : { ok: false, error: `Tag ${ref.path} is unavailable.` };
  }

  private completeArrayMember(ref: TagRef, tag: BundleTag): void {
    const entry = this.entry(ref);
    if (!entry || !/\[-?\d+(?:,-?\d+)*\]$/.test(ref.path) || entry.sample.dataType !== "Unknown") return;
    const entries = this.scopes.get(ref.scope)!;
    const zeroed = (member: BundleTag): BundleTag => ({
      name: member.name, dataType: member.dataType, members: member.members.map(zeroed),
    });
    const typed = zeroed(tag);
    entry.sample = samples(typed, ref.path)[0];
    const addToGlobal = (member: Entry): void => {
      const { path } = member.ref;
      this.global.set(path, this.global.has(path) ? undefined : member);
      for (const child of member.children.values()) addToGlobal(child);
    };
    for (const child of typed.members) {
      const path = tagMemberPath(ref.path, typed.dataType, child.name);
      const member = addTree(entries, ref.scope, child, path, entry);
      entry.children.set(child.name.replace(/^\./, ""), member);
      if (!this.instances.has(ref.scope)) addToGlobal(member);
    }
    entry.start = entry.sample.value;
    entry.current = entry.start;
    // The exported parent kept the array index but omitted the definition of its members.
    for (let parent = entry.parent; parent; parent = parent.parent) {
      parent.start = objectValue(parent, "start");
      refreshValue(parent);
    }
  }

  private update(writes: ReadonlyMap<Entry, TagValue>, source: WriteSource): void {
    const refs: TagRef[] = [];
    const parents = new Set<Entry>();
    const time = Date.now();
    for (const [entry, value] of writes) {
      if (entry.current === value) continue;
      this.logEntries.push({ time, ref: entry.ref, oldValue: entry.current, newValue: value, source });
      entry.current = value;
      if (value === entry.start) this.modified.delete(entry);
      else if (typeof value !== "object") this.modified.set(entry, value);
      refs.push(entry.ref);
      for (let parent = entry.parent; parent; parent = parent.parent) parents.add(parent);
    }
    for (const parent of [...parents].sort((a, b) => b.depth - a.depth)) {
      refreshValue(parent);
      refs.push(parent.ref);
    }
    if (refs.length > 0) this.notify(refs);
  }

  private notify(refs: readonly TagRef[]): void {
    this.version++;
    for (const listener of this.listeners) listener(refs);
  }
}
