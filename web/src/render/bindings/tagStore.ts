import type { BundleTag, BundleTagTable } from "../../bundle/types";
import type { ScriptTagRegistration } from "../../scripts/scriptTagMirror";
import type { TagSample, TagValue } from "./evaluate";
import { languageId } from "./languageId";
import { coerceTagInput, isCalendarType } from "./tagInput";
import type { ScalarTagValue } from "./tagInput";
import { compiledTag, deviceScope, record, samples, tagMemberKey, tagMemberPath } from "./tagValues";

export { tagMemberPath } from "./tagValues";

export interface TagRef {
  readonly scope: string;
  readonly path: string;
}

export interface StoreTagSample extends Omit<TagSample, "source"> {
  ref: TagRef;
  source: "start" | "zero" | "simulated";
}

export type WriteSource = "you" | "scenario" | "io-field" | "script" | "timer";
export type WriteResult = { ok: true } | { ok: false; error: string };

export interface SimulatedUser {
  readonly name: string;
  readonly roles: readonly string[];
}

export interface TagWrite {
  readonly time: number;
  readonly ref: TagRef;
  readonly oldValue: TagValue;
  readonly newValue: TagValue;
  readonly source: WriteSource;
  readonly scriptName?: string;
}

export interface TagMirrorValue {
  readonly ref: TagRef;
  readonly value: ScalarTagValue;
  readonly timestamp: number;
  /** Internal worker state only. The scenario file simply omits a reset leaf. */
  readonly reset?: true;
}

export type PlannedScalarWrite = Pick<TagMirrorValue, "ref" | "value">;
type ScalarWriteError = Extract<WriteResult, { ok: false }>;
type ScalarWritePlan = ({ ok: true } & PlannedScalarWrite)
  | (ScalarWriteError & { reason: "conversion" | "invalid" | "missing" });

interface Entry {
  ref: TagRef;
  sample: TagSample;
  parent: Entry | undefined;
  depth: number;
  children: Map<string, Entry>;
  start: TagValue;
  current: TagValue;
  timestamp?: number;
  inferred?: true;
  inferredLeafType?: string;
  inferenceConflict?: true;
}

interface InstanceScope {
  upstream: string;
  aliases: Readonly<Record<string, string>>;
  localTags: readonly unknown[];
  deviceScope: string;
  address?: ScenarioInstanceAddress;
  instanceNamespace?: string;
}
export interface ScenarioInstanceAddress {
  rootScreen: string;
  route: readonly { itemId: string; targetPath: string }[];
}
export interface ScenarioInstanceValues extends ScenarioInstanceAddress {
  values: Readonly<Record<string, ScalarTagValue>>;
}
export interface ScenarioInstanceRegistration {
  address: ScenarioInstanceAddress;
  localTags: readonly unknown[];
  upstream: string;
  aliases: Readonly<Record<string, string>>;
}

type Subscriptions = (changed: readonly TagRef[]) => void;
type Entries = Map<string, Entry | undefined>;

interface PathSegment {
  path: string;
  key: string;
}

const BUNDLE_SCOPE = "";
const SYSTEM_SCOPE = "\0system";
const CURRENT_LANGUAGE = "@CurrentLanguage";
const USER_NAME = "@UserName";
const writeLogCapacity = 2_000;
const ok: WriteResult = { ok: true };

export function tagRefKey({ scope, path }: TagRef): string {
  return JSON.stringify([scope, path]);
}

export function isArrayTag(value: TagValue, dataType: string): boolean {
  return Array.isArray(value) || /(?:^array\b|array$)/i.test(dataType.trim());
}

export function scenarioInstanceScope({ rootScreen, route }: ScenarioInstanceAddress): string {
  return "\0faceplate:" + JSON.stringify([rootScreen, ...route.map(({ itemId, targetPath }) => [itemId, targetPath])]);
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
      const key = tagMemberKey(member.dataType, child.name);
      entry.children.set(key, add(child, tagMemberPath(name, member.dataType, key), entry));
    }
    return entry;
  }
  return add(tag, path, parent);
}

function objectValue(entry: Entry, kind: "start" | "current"): TagValue {
  return Object.fromEntries([...entry.children].flatMap(([key, child]) =>
    child.inferenceConflict ? [] : [[key, child[kind]] as const]));
}

function refreshValue(entry: Entry): void {
  entry.current = [...entry.children.values()].every((child) => child.current === child.start)
    ? entry.start : objectValue(entry, "current");
}

function planLeafWrite(entry: Entry, rawValue: unknown): { ok: true; value: ScalarTagValue } | ScalarWriteError {
  const { dataType } = entry.sample;
  const value = coerceTagInput(dataType, rawValue);
  return value === undefined
    ? { ok: false, error: `${entry.ref.path} requires a valid ${dataType.replace(/^ChromDataType_/i, "")} value.` }
    : { ok: true, value };
}

function planWrite(entry: Entry, rawValue: unknown, writes: Map<Entry, ScalarTagValue>): WriteResult {
  if (entry.inferenceConflict) {
    return { ok: false, error: `Tag ${entry.ref.path} has conflicting faceplate tag types.` };
  }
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
  const plan = planLeafWrite(entry, rawValue);
  if (!plan.ok) return plan;
  writes.set(entry, plan.value);
  return ok;
}

function planReset(entry: Entry, writes: Map<Entry, TagValue>, supplied: ReadonlyMap<Entry, ScalarTagValue>): void {
  if (supplied.has(entry)) writes.set(entry, entry.start);
  for (const child of entry.children.values()) planReset(child, writes, supplied);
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

function canonicalUser(user: SimulatedUser | undefined): SimulatedUser | undefined {
  return user && !user.name.trim() ? { name: "", roles: [] } : user;
}

function pathSegments(path: string): readonly PathSegment[] {
  const root = /^[^.[\]]+(?=(?:\.[^.[\]]+|\[-?\d+(?:,\s*-?\d+)*\])*$)/.exec(path)?.[0];
  if (!root) return [];
  return [
    { path: root, key: root },
    ...[...path.matchAll(/\.([^.[\]]+)|\[(-?\d+(?:,\s*-?\d+)*)\]/g)].map((match) => ({
      path: path.slice(0, match.index + match[0].length),
      key: match[1] ?? match[2]!.replaceAll(/\s/g, ""),
    })),
  ];
}

function refreshAncestors(owner: Entry | undefined): void {
  for (; owner; owner = owner.parent) {
    owner.start = objectValue(owner, "start");
    refreshValue(owner);
  }
}

export class TagStore {
  private scopes = new Map<string, Entries>();
  private global = new Map<string, Entry | undefined>();
  private instances = new Map<string, InstanceScope>();
  // Current scenario inputs include explicit defaults. Timestamps outlive a
  // reset for stale-write detection, so they cannot establish readiness.
  private supplied = new Map<Entry, ScalarTagValue>();
  private readonly listeners = new Set<Subscriptions>();
  private readonly logEntries: TagWrite[] | undefined;
  private nextLogIndex = 0;
  private version = 0;
  private culture: string;
  private user: SimulatedUser | undefined;
  private hasDeviceScopes: boolean;

  constructor(tables: readonly BundleTagTable[], language = "en-US", options?: { logWrites?: boolean }) {
    this.logEntries = options?.logWrites === false ? undefined : [];
    this.culture = language;
    for (const table of tables) {
      const scope = this.tableScope(table.path);
      const entries = this.scopes.get(scope) ?? new Map<string, Entry | undefined>();
      this.scopes.set(scope, entries);
      for (const tag of table.tags) addTree(entries, scope, tag);
    }
    this.hasDeviceScopes = tables.length === 0 || [...this.scopes.keys()].some((scope) => scope !== BUNDLE_SCOPE);
    for (const entries of this.scopes.values()) {
      for (const [path, entry] of entries) this.global.set(path, this.global.has(path) ? undefined : entry);
    }

    const system = new Map<string, Entry | undefined>();
    addTree(system, SYSTEM_SCOPE, { name: CURRENT_LANGUAGE, dataType: "DInt", members: [], startValue: String(languageId(language)) });
    addTree(system, SYSTEM_SCOPE, { name: USER_NAME, dataType: "String", members: [] });
    this.scopes.set(SYSTEM_SCOPE, system);
  }

  get language(): string { return this.culture; }
  get simulatedUser(): SimulatedUser | undefined { return this.user; }
  /** Expose a stable snapshot of the ring, ordered oldest first. */
  get log(): readonly TagWrite[] {
    const entries = this.logEntries;
    if (!entries) return [];
    if (entries.length < writeLogCapacity || this.nextLogIndex === 0) return entries.slice();
    return entries.slice(this.nextLogIndex).concat(entries.slice(0, this.nextLogIndex));
  }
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
    address?: ScenarioInstanceAddress, instanceNamespace?: string,
  ): void {
    if (this.scopes.has(scope)) return;
    const entries = new Map<string, Entry | undefined>();
    this.scopes.set(scope, entries);
    const deviceScope = address ? this.screenScope(address.rootScreen) : this.instances.get(upstream)?.deviceScope ?? upstream;
    this.instances.set(scope, { upstream, aliases, localTags, deviceScope,
      ...(address && { address }), ...(instanceNamespace !== undefined && { instanceNamespace }) });

    const visit = (tag: BundleTag, path: string, ref = this.resolve({ scope, path })) => {
      if (ref.scope !== scope) this.inferAlias(ref, tag);
      for (const child of tag.members) visit(child, tagMemberPath(path, tag.dataType, child.name));
    };
    for (const rawTag of localTags) {
      const tag = compiledTag(rawTag);
      if (!tag) continue;
      const ref = this.resolve({ scope, path: tag.name });
      if (ref.scope === scope) addTree(entries, scope, tag);
      visit(tag, tag.name, ref);
    }
  }

  retireInstanceNamespace(instanceNamespace: string): void {
    const scopes = [...this.instances].flatMap(([scope, instance]) =>
      instance.instanceNamespace === instanceNamespace ? [scope] : []);
    this.retireInstanceScopes(scopes);
  }

  /** Drop temporary instance state while keeping aliased device values and write history. */
  retireInstanceScopes(scopes: readonly string[]): void {
    const refs: TagRef[] = [];
    for (const scope of scopes) {
      const instance = this.instances.get(scope);
      if (instance?.instanceNamespace === undefined || instance.address) continue;
      const entries = this.scopes.get(scope);
      const previousRefs = refs.length;
      for (const entry of entries?.values() ?? []) {
        if (!entry) continue;
        this.supplied.delete(entry);
        refs.push(entry.ref);
      }
      // Alias-only instances still need a registration update on subscribers.
      if (refs.length === previousRefs) refs.push({ scope, path: "" });
      this.instances.delete(scope);
      this.scopes.delete(scope);
    }
    if (refs.length) this.notify(refs);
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
        return this.entry(resolved)?.ref ?? resolved;
      }
    }
    return ref;
  }

  read(ref: TagRef): StoreTagSample | undefined {
    const entry = this.entry(this.resolve(ref));
    if (!entry || entry.inferenceConflict) return undefined;
    return {
      ...entry.sample,
      ref: entry.ref,
      name: ref.path,
      value: entry.current,
      source: entry.current === entry.start ? entry.sample.source : "simulated",
    };
  }

  tagStartValue(ref: TagRef): TagValue | undefined {
    const entry = this.entry(this.resolve(ref));
    return entry?.inferenceConflict ? undefined : entry?.start;
  }

  isTriggerReady(ref: TagRef): boolean {
    const root = this.entry(this.resolve(ref));
    if (!root || root.inferenceConflict) return false;
    // A configured member does not configure the entire structure. A write
    // to a member, however, supplies data for subscribers of its ancestors.
    if (root.sample.source === "start") return true;
    const pending = [root];
    while (pending.length) {
      const entry = pending.pop()!;
      if (entry.inferenceConflict) continue;
      if (this.supplied.has(entry)) return true;
      for (const child of entry.children.values()) pending.push(child);
    }
    return false;
  }

  tagTimestamp(ref: TagRef): number | undefined {
    const root = this.entry(this.resolve(ref));
    if (!root || root.inferenceConflict) return undefined;
    const pending = [root];
    let timestamp: number | undefined;
    while (pending.length > 0) {
      const entry = pending.pop()!;
      if (entry.inferenceConflict) continue;
      if (entry.timestamp !== undefined) timestamp = Math.max(timestamp ?? entry.timestamp, entry.timestamp);
      for (const child of entry.children.values()) pending.push(child);
    }
    return timestamp;
  }

  /** Triggers and script reads share the same lower bound for pre-scenario writes. */
  scriptTimestamp(ref: TagRef, startTime: number): number {
    return Math.max(startTime, this.tagTimestamp(ref) ?? startTime);
  }

  /** Mirrors written leaf values, including leaves changed back to their starts. */
  snapshotScriptValues(refs?: readonly TagRef[]): readonly TagMirrorValue[] {
    const pending = refs === undefined
      ? [...this.scopes.values()].flatMap((entries) => [...entries.values()])
      : refs.map((ref) => this.entry(this.resolve(ref)));
    const seen = new Set<Entry>();
    const values: TagMirrorValue[] = [];
    for (let index = 0; index < pending.length; index++) {
      const entry = pending[index];
      if (!entry || seen.has(entry) || entry.inferenceConflict) continue;
      seen.add(entry);
      for (const child of entry.children.values()) pending.push(child);
      if (entry.children.size > 0 || typeof entry.current === "object" || entry.timestamp === undefined ||
          (entry.ref.scope === SYSTEM_SCOPE && entry.ref.path === CURRENT_LANGUAGE)) continue;
      values.push({ ref: entry.ref, value: entry.current, timestamp: entry.timestamp,
        ...(!this.supplied.has(entry) && { reset: true }) });
    }
    return values;
  }

  /** Apply a trusted mirror batch to canonical leaves using the ordinary write conversions. */
  applyScriptValues(values: readonly TagMirrorValue[]): WriteResult {
    const writes = new Map<Entry, ScalarTagValue>();
    const timestamps = new Map<Entry, number>();
    const supplied = new Set<Entry>();
    for (const { ref, value, timestamp, reset } of values) {
      const entry = this.entry(ref);
      if (!entry || entry.ref.scope !== ref.scope || entry.ref.path !== ref.path || entry.children.size > 0 ||
          (entry.ref.scope === SYSTEM_SCOPE && entry.ref.path === CURRENT_LANGUAGE) || timestamps.has(entry) ||
          !Number.isFinite(timestamp) || timestamp < 0 || (reset && value !== entry.start)) {
        return { ok: false, error: "The script tag mirror contains an invalid scalar update." };
      }
      // Only a calendar tag with no captured start uses the numeric zero
      // sentinel. It is never a valid user, scenario or script input.
      if (reset === true && !entry.inferenceConflict && entry.sample.source === "zero" && value === 0
        && isCalendarType(entry.sample.dataType)) {
        writes.set(entry, value);
      } else {
        const result = planWrite(entry, value, writes);
        if (!result.ok) return result;
        if (!reset) supplied.add(entry);
      }
      timestamps.set(entry, timestamp);
    }
    this.update(writes, "script", [], { timestamps, supplied });
    return ok;
  }

  snapshotScriptRegistrations(): readonly ScriptTagRegistration[] {
    return [...this.instances].map(([scope, { localTags, upstream, aliases, address, instanceNamespace }]) => ({
      scope, localTags, upstream, aliases, ...(address && { address }), ...(instanceNamespace !== undefined && { instanceNamespace }),
    }));
  }

  inferredTags(scope: string): readonly { ref: TagRef; dataType: string }[] {
    const entries = scope === BUNDLE_SCOPE ? this.global : this.scopes.get(scope);
    return [...new Set(entries?.values())].flatMap((entry) =>
      entry?.inferred && entry.inferredLeafType && !entry.inferenceConflict
        ? [{ ref: entry.ref, dataType: entry.sample.dataType }] : []);
  }

  write(ref: TagRef, value: unknown, source: WriteSource = "you", scriptName?: string): WriteResult {
    const writes = new Map<Entry, ScalarTagValue>();
    const result = this.prepareWrite(ref, value, writes);
    if (result.ok) this.update(writes, source, [], scriptName !== undefined ? { scriptName } : undefined);
    return result;
  }

  /** Validate and coerce a script write without changing the value, history or timestamp. */
  planScalarWrite(ref: TagRef, value: unknown): ScalarWritePlan {
    const resolved = this.resolve(ref);
    const error = this.systemWriteError(resolved, "script");
    if (error) return { ok: false, reason: "invalid", error };
    const entry = this.entry(resolved);
    if (!entry || entry.inferenceConflict) {
      return { ok: false, reason: "missing", error: `Tag ${JSON.stringify(ref.path)} is unavailable.` };
    }
    if (entry.children.size > 0 || typeof entry.current === "object" || isArrayTag(entry.current, entry.sample.dataType)) {
      return { ok: false, reason: "invalid", error: `Write a scalar member of ${JSON.stringify(ref.path)}.` };
    }
    const plan = planLeafWrite(entry, value);
    return plan.ok ? { ...plan, ref: entry.ref } : { ...plan, reason: "conversion" };
  }

  applyPlannedScalarWrites(writes: readonly PlannedScalarWrite[]): void {
    for (let index = 0; index < writes.length; index++) {
      const { ref, value } = writes[index]!;
      const result = this.write(ref, value, "script");
      if (!result.ok) throw new Error(result.error);
      if (this.read(ref)?.value !== value) throw new Error("The script tag mirror did not apply a planned write.");
    }
  }

  applyScenario(scope: string, values: Readonly<Record<string, ScalarTagValue>>,
    instances: readonly ScenarioInstanceValues[] = [], registrations: readonly ScenarioInstanceRegistration[] = [],
    user?: SimulatedUser): WriteResult {
    const simulatedUser = canonicalUser(user);
    // Cold placements can infer aliases and change existing tag definitions. Keep those
    // changes private until every value has been checked against the inferred types.
    const pending = registrations.filter(({ address }) => !this.instances.has(scenarioInstanceScope(address)));
    const staged = pending.length ? this.stageRegistrations(pending) : this;
    const overrides = new Map<Entry, ScalarTagValue>();
    for (const [path, value] of Object.entries(values)) {
      if (simulatedUser !== undefined && systemPath(path) === USER_NAME) continue;
      const result = staged.prepareWrite({ scope, path }, value, overrides, "device");
      if (!result.ok) return result;
    }
    const userRef = { scope: SYSTEM_SCOPE, path: USER_NAME };
    if (simulatedUser !== undefined) {
      const result = staged.prepareWrite(userRef, simulatedUser.name, overrides, "device");
      if (!result.ok) return result;
    }
    const seen = new Set<string>();
    for (const instance of instances) {
      const instanceScope = scenarioInstanceScope(instance);
      if (seen.has(instanceScope)) return { ok: false, error: "The scenario repeats a faceplate placement." };
      if (staged.instances.get(instanceScope)?.deviceScope !== scope) {
        return { ok: false, error: "The scenario's faceplate placement is unavailable on this device." };
      }
      seen.add(instanceScope);
      for (const [path, value] of Object.entries(instance.values)) {
        const result = staged.prepareWrite({ scope: instanceScope, path }, value, overrides, "instance");
        if (!result.ok) return result;
      }
    }
    const writes = new Map<Entry, TagValue>();
    for (const entry of staged.supplied.keys()) {
      if (staged.scenarioIncludes(scope, entry) || staged.instances.get(entry.ref.scope)?.deviceScope === scope) {
        writes.set(entry, entry.start);
      }
    }
    for (const [entry, value] of overrides) writes.set(entry, value);
    const userEntry = staged.entry(userRef)!;
    if (overrides.has(userEntry) && staged.supplied.has(userEntry) && writes.get(userEntry) === userEntry.current) {
      writes.delete(userEntry);
    }
    const changed = staged === this ? [] : this.commitRegistrations(staged);
    this.update(writes, "scenario", changed, { supplied: overrides, userChanged: this.replaceSimulatedUser(simulatedUser) });
    return ok;
  }

  scenarioValues(scope: string): Readonly<Record<string, ScalarTagValue>> {
    return Object.fromEntries([...this.supplied].filter(([entry]) => this.scenarioIncludes(scope, entry))
      .map(([entry, value]) => [entry.ref.path, value]));
  }

  scenarioInstanceValues(scope: string): readonly ScenarioInstanceValues[] {
    const valuesByInstance = new Map<ScenarioInstanceAddress, Map<string, ScalarTagValue>>();
    for (const [entry, value] of this.supplied) {
      const instance = this.instances.get(entry.ref.scope);
      if (instance?.deviceScope !== scope || !instance.address) continue;
      const values = valuesByInstance.get(instance.address) ?? new Map<string, ScalarTagValue>();
      values.set(entry.ref.path, value);
      valuesByInstance.set(instance.address, values);
    }
    return [...valuesByInstance].map(([address, values]) => ({ ...address, values: Object.fromEntries(values) }));
  }

  reset(ref?: TagRef): void {
    const writes = new Map<Entry, TagValue>();
    if (ref) {
      const resolved = this.resolve(ref);
      if (this.user !== undefined && resolved.scope === SYSTEM_SCOPE && resolved.path === USER_NAME) return;
      const entry = this.entry(resolved);
      if (entry) planReset(entry, writes, this.supplied);
      this.update(writes, "you", [], { supplied: new Set<Entry>() });
      return;
    }
    for (const entry of this.supplied.keys()) writes.set(entry, entry.start);
    this.update(writes, "you", [], { supplied: new Set<Entry>(), userChanged: this.replaceSimulatedUser(undefined) });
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
    entry.timestamp = Date.now();
    this.notify([ref]);
  }

  setSimulatedUser(user: SimulatedUser | undefined, source: WriteSource = "you", scriptName?: string): void {
    const simulatedUser = canonicalUser(user);
    const entry = this.entry({ scope: SYSTEM_SCOPE, path: USER_NAME })!;
    const name = simulatedUser?.name ?? entry.start;
    const writes = new Map<Entry, TagValue>();
    // Logout explicitly supplies the empty name. Clearing simulation returns
    // to the implicit default even if the visible text was already empty.
    if (entry.current !== name || this.supplied.has(entry) !== (simulatedUser !== undefined)) writes.set(entry, name);
    this.update(writes, source, [], {
      ...(simulatedUser === undefined && { supplied: new Set<Entry>() }),
      userChanged: this.replaceSimulatedUser(simulatedUser), ...(scriptName !== undefined && { scriptName }),
    });
  }

  private replaceSimulatedUser(user: SimulatedUser | undefined): boolean {
    const previous = this.user;
    if (user === previous || user && previous && user.name === previous.name
      && user.roles.length === previous.roles.length && user.roles.every((role, index) => role === previous.roles[index])) {
      return false;
    }
    this.user = user && Object.freeze({ name: user.name, roles: Object.freeze([...user.roles]) });
    return true;
  }

  private entry(ref: TagRef): Entry | undefined {
    return ref.scope === BUNDLE_SCOPE ? this.global.get(ref.path) : this.scopes.get(ref.scope)?.get(ref.path);
  }

  private scenarioIncludes(scope: string, entry: Entry): boolean {
    return entry.ref.scope === SYSTEM_SCOPE || entry.ref.scope === scope
      || scope === BUNDLE_SCOPE && this.global.get(entry.ref.path) === entry;
  }

  private systemWriteError(ref: TagRef, mode?: "scenario" | "script"): string | undefined {
    if (ref.scope !== SYSTEM_SCOPE) return undefined;
    if (ref.path === CURRENT_LANGUAGE) return "Change @CurrentLanguage using the language selector.";
    if (ref.path !== USER_NAME) return undefined;
    if (mode === "script") return "@UserName can only change through UserManagement.";
    if (mode !== "scenario" && this.user !== undefined) return "Change @UserName through the simulated user controls.";
    return undefined;
  }

  private prepareWrite(ref: TagRef, value: unknown, writes: Map<Entry, ScalarTagValue>,
    scenario?: "device" | "instance"): WriteResult {
    const resolved = this.resolve(ref);
    if (scenario === "instance" && resolved.scope !== ref.scope) {
      return { ok: false, error: `Tag ${ref.path} is an alias and must be applied through its device or system value.` };
    }
    const error = this.systemWriteError(resolved, scenario ? "scenario" : undefined);
    if (error) return { ok: false, error };
    const entry = this.entry(resolved);
    if (scenario && entry && writes.has(entry)) return { ok: false, error: `The scenario repeats tag ${ref.path}.` };
    return entry ? planWrite(entry, value, writes) : { ok: false, error: `Tag ${ref.path} is unavailable.` };
  }

  private stageRegistrations(registrations: readonly ScenarioInstanceRegistration[]): TagStore {
    const staged = new TagStore([], this.culture);
    const copies = new Map<Entry, Entry>();
    function copy(entry: Entry): Entry {
      const existing = copies.get(entry);
      if (existing) return existing;
      const clone: Entry = { ...entry, children: new Map() };
      copies.set(entry, clone);
      clone.parent = entry.parent && copy(entry.parent);
      for (const [key, child] of entry.children) clone.children.set(key, copy(child));
      return clone;
    }
    function copyEntries(entries: Entries): Entries {
      return new Map([...entries].map(([path, entry]) => [path, entry && copy(entry)]));
    }
    staged.scopes = new Map([...this.scopes].map(([scope, entries]) => [scope, copyEntries(entries)]));
    staged.global = copyEntries(this.global);
    staged.instances = new Map(this.instances);
    staged.supplied = new Map([...this.supplied].map(([entry, value]) => [copy(entry), value]));
    staged.hasDeviceScopes = this.hasDeviceScopes;
    for (const { address, localTags, upstream, aliases } of registrations) {
      staged.registerInstance(scenarioInstanceScope(address), localTags, upstream, aliases, address);
    }
    return staged;
  }

  private commitRegistrations(staged: TagStore): readonly TagRef[] {
    const changed: TagRef[] = [];
    for (const entries of staged.scopes.values()) {
      for (const entry of entries.values()) {
        if (!entry) continue;
        const previous = this.entry(entry.ref);
        if (!previous || previous.sample !== entry.sample || previous.current !== entry.current
          || previous.inferenceConflict !== entry.inferenceConflict) changed.push(entry.ref);
      }
    }
    this.scopes = staged.scopes;
    this.global = staged.global;
    this.instances = staged.instances;
    this.supplied = staged.supplied;
    return changed;
  }

  private inferAlias(ref: TagRef, tag: BundleTag): void {
    if (ref.scope === SYSTEM_SCOPE) return;
    const type = tag.dataType.replace(/^ChromDataType_/i, "").toLowerCase();
    const scalar = tag.members.length === 0 && !/(?:array|struct)/i.test(type);
    if (scalar && type === "unknown") return;
    const entry = this.entry(ref) ?? this.addAliasPath(ref);
    if (!entry || entry.inferenceConflict) return;
    const conflictingType = entry.inferredLeafType && (!scalar || entry.inferredLeafType !== type);
    if (conflictingType || scalar && entry.inferred && entry.children.size > 0) {
      entry.inferenceConflict = true;
      this.supplied.delete(entry);
      entry.current = entry.start;
      refreshAncestors(entry.parent);
    } else if (scalar && entry.children.size === 0 && entry.sample.dataType === "Unknown") {
      // The compiled local schema supplies the type; only the device supplies recorded starts.
      const { startValue } = entry.sample;
      const typed = { ...tag, ...(startValue !== undefined ? { startValue } : {}) };
      entry.sample = samples(typed, entry.ref.path, startValue === undefined)[0];
      entry.inferredLeafType = type;
      entry.start = entry.sample.value;
      entry.current = entry.start;
      refreshAncestors(entry.parent);
    }
  }

  private addAliasPath(ref: TagRef): Entry | undefined {
    const segments = pathSegments(ref.path);
    const root = segments[0];
    if (!root) return undefined;
    const globalRoot = ref.scope === BUNDLE_SCOPE ? this.global.get(root.path) : undefined;
    if (ref.scope === BUNDLE_SCOPE && this.global.has(root.path) && !globalRoot) return undefined;
    const scope = globalRoot?.ref.scope ?? ref.scope;
    const entries = this.scopes.get(scope) ?? new Map<string, Entry | undefined>();
    this.scopes.set(scope, entries);
    let parent: Entry | undefined;
    let changed = false;
    for (const { path, key } of segments) {
      let entry = entries.get(path);
      if (entries.has(path) && !entry) return undefined;
      if (!entry) {
        entry = parent?.children.get(key);
        if (!entry) {
          if (parent?.inferenceConflict || parent?.inferredLeafType || parent
            && parent.children.size === 0 && parent.sample.dataType !== "Unknown"
            && !/(?:array|struct)/i.test(parent.sample.dataType)) return undefined;
          entry = entryFor({ scope, path }, { name: path, dataType: "Unknown", source: "zero", value: 0 }, parent);
          entry.inferred = true;
          parent?.children.set(key, entry);
          changed = true;
        }
        entries.set(path, entry);
        if (!this.instances.has(scope)) {
          const previous = this.global.get(path);
          this.global.set(path, this.global.has(path) && previous !== entry ? undefined : entry);
        }
      }
      parent = entry;
    }
    if (changed) refreshAncestors(parent?.parent);
    return parent;
  }

  private update(writes: ReadonlyMap<Entry, TagValue>, source: WriteSource,
    changed: readonly TagRef[] = [],
    metadata?: { timestamps?: ReadonlyMap<Entry, number>; scriptName?: string; userChanged?: boolean;
      supplied?: ReadonlyMap<Entry, ScalarTagValue> | ReadonlySet<Entry> }): void {
    const refs = new Set(changed);
    const parents = new Set<Entry>();
    const time = Date.now();
    for (const [entry, value] of writes) {
      const timestamp = metadata?.timestamps?.get(entry);
      const supplied = metadata?.supplied?.has(entry) ?? true;
      if (entry.current === value && supplied === this.supplied.has(entry)) {
        // A no-op is not sent to subscribers. Keep both clocks aligned, but
        // always accept an authoritative timestamp from a mirror snapshot.
        if (timestamp !== undefined) entry.timestamp = timestamp;
        continue;
      }
      entry.timestamp = timestamp ?? time;
      if (!supplied) this.supplied.delete(entry);
      else if (typeof value !== "object") this.supplied.set(entry, value);
      if (entry.current !== value) {
        if (this.logEntries) {
          this.logEntries[this.nextLogIndex] = { time: entry.timestamp, ref: entry.ref, oldValue: entry.current, newValue: value,
            source, ...(metadata?.scriptName !== undefined && { scriptName: metadata.scriptName }) };
          this.nextLogIndex = (this.nextLogIndex + 1) % writeLogCapacity;
        }
        entry.current = value;
      }
      refs.add(entry.ref);
      for (let parent = entry.parent; parent; parent = parent.parent) parents.add(parent);
    }
    for (const parent of [...parents].sort((a, b) => b.depth - a.depth)) {
      refreshValue(parent);
      refs.add(parent.ref);
    }
    if (refs.size > 0 || metadata?.userChanged) this.notify([...refs]);
  }

  private notify(refs: readonly TagRef[]): void {
    this.version++;
    for (const listener of this.listeners) listener(refs);
  }
}
