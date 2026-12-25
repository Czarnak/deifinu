import type { TagValue } from "../render/bindings/evaluate";
import { integerValue, integerWidth, isRealType, numberValue, scalarType } from "../render/bindings/scalarValues";
import type { ScalarTagValue } from "../render/bindings/tagInput";
import { isArrayTag, type PlannedScalarWrite, type StoreTagSample, type TagRef, type TagStore } from "../render/bindings/tagStore";
import { canonicalScriptApiPath, classifyScriptApi, type ScriptApiContext, type ScriptApiOperation } from "./scriptApi";
import { normalizeScriptItemWrite, scriptItemFields, type ScriptItemValue } from "./scriptItemValues";
import {
  isRaisedInterfaceEvent, raisedEventLimit, type RaisedInterfaceEvent,
  isScriptUiEffect, type ScriptFaceplateProperties, type ScriptItemsSnapshot, type ScriptItemWrite, type ScriptTriggerTag,
  type ScriptUiEffect,
} from "./scriptWorkerProtocol";

const errorCode = { ok: 0, missing: 1, invalid: 2, offline: 3, conversion: 0x8010_340f } as const;
const errorDescriptions = ["No error.", "Tag is unavailable.", "Value or operation is invalid.", "Not simulated."];
const conversionDescription = "Conversion not allowed.";
const goodQuality = 0xc0;
const apply = Reflect.apply;
const nativePush = Reflect.get(Array.prototype, "push") as (value: object) => number;
const nativeIncludes = Reflect.get(Array.prototype, "includes") as (value: string) => boolean;
const nativeTrim = Reflect.get(String.prototype, "trim");
const own = Object.hasOwn;
const create = Object.create;
const assign = Object.assign;
const clone = globalThis.structuredClone.bind(globalThis);
const freeze = Object.freeze;
const isFrozen = Object.isFrozen;
const values = Object.values;
const RuntimeDate = Date;
const RuntimePromise = Promise;
const PendingValues = WeakMap;
const pendingGet = Reflect.get(PendingValues.prototype, "get") as (ref: TagRef) => ScalarTagValue | undefined;
const pendingSet = Reflect.get(PendingValues.prototype, "set") as (ref: TagRef, value: ScalarTagValue) => void;
const traceTime = Date.now.bind(Date);

function append<T extends object>(list: T[], value: T): void {
  apply(nativePush, list, [value]);
}

function readonlyFaceplateValue(value: TagValue | undefined): TagValue | undefined {
  if (typeof value !== "object") return value;
  const copy = clone(value);
  const pending = [copy];
  for (let index = 0; index < pending.length; index++) {
    const record = pending[index];
    if (!record || isFrozen(record)) continue;
    freeze(record);
    const members = values(record);
    for (let memberIndex = 0; memberIndex < members.length; memberIndex++) {
      const member = members[memberIndex];
      if (typeof member === "object") append(pending, member);
    }
  }
  return copy;
}

interface ScriptItemViewEntry {
  readonly nodeId: string;
  readonly name: string;
  readonly values: Record<string, ScriptItemValue | undefined>;
  readonly writable: readonly string[];
}

/** Per-invocation values, shared only with work resumed from that invocation. */
export function createScriptItemView(snapshot: ScriptItemsSnapshot) {
  const byId = create(null) as Record<string, ScriptItemViewEntry | undefined>;
  const byName = create(null) as Record<string, ScriptItemViewEntry | undefined>;
  for (let index = 0; index < snapshot.items.length; index++) {
    const item = snapshot.items[index];
    if (!item) continue;
    const values = assign(create(null) as ScriptItemViewEntry["values"], item.values);
    const entry: ScriptItemViewEntry = { nodeId: item.nodeId, name: item.name, writable: item.writable, values };
    byId[item.nodeId] = own(byId, item.nodeId) ? undefined : entry;
    if (item.named !== false) byName[item.name] = own(byName, item.name) ? undefined : entry;
  }
  return {
    screenName: snapshot.screenName,
    item: snapshot.itemId === undefined ? undefined : byId[snapshot.itemId],
    node(nodeId: string): ScriptItemViewEntry | undefined {
      return byId[nodeId];
    },
    named(name: string): ScriptItemViewEntry | undefined {
      const item = byName[name];
      return item && byId[item.nodeId] === item ? item : undefined;
    },
  };
}

export type ScriptItemView = ReturnType<typeof createScriptItemView>;

export interface ScriptRuntimeSlice {
  readonly scope: string;
  readonly startTime: number;
  readonly placementId?: string;
  readonly items?: ScriptItemView;
  readonly faceplateProperties?: ScriptFaceplateProperties;
}

export interface ScriptTagRead extends TagRef {
  /** The spelling used by the script when it differs from the canonical tag path. */
  readonly accessPath?: string;
}

export interface ScriptRuntimeEffects {
  readonly reads: ScriptTagRead[];
  readonly writes: { path: string; ref: TagRef; previousValue: ScalarTagValue; value: ScalarTagValue }[];
  readonly traces: { message: string; severity: number; time: number }[];
  readonly problems: { code: string; message: string }[];
  readonly itemWrites?: ScriptItemWrite[];
  readonly ui?: ScriptUiEffect[];
  readonly raisedEvents?: RaisedInterfaceEvent[];
}

type ActiveScriptEffects = ScriptRuntimeEffects & { readonly ui: ScriptUiEffect[] };

interface ActiveScriptLease {
  readonly slice: ScriptRuntimeSlice;
  readonly effects: ActiveScriptEffects;
  readonly pendingWrites: PlannedScalarWrite[];
  pendingValues: WeakMap<TagRef, ScalarTagValue>;
}

export type ScriptRuntimeResult<T> =
  | { ok: true; value: T; effects: ScriptRuntimeEffects }
  | { ok: false; error: unknown; effects: ScriptRuntimeEffects };

export interface ScriptTag {
  readonly Name: string;
  readonly QualityCode: number;
  readonly Quality: number;
  readonly TimeStamp: Date | 0;
  readonly LastError: number;
  readonly ErrorDescription: string;
  Value: unknown;
  Read(readType?: number): TagValue | undefined;
  Write(value?: unknown, writeType?: number): number;
}

interface ScriptTagSet {
  (key: string | number): ScriptTag | undefined;
  readonly Count: number;
  Item(key: string | number): ScriptTag | undefined;
  Read(readType?: number): void;
  Write(): void;
  Add(tags: unknown): ScriptTag[];
  Remove(tags: unknown): void;
}

type ScriptTags = ((name: string) => ScriptTag) & {
  Item(name: string): ScriptTag;
  CreateTagSet(tags?: unknown): ScriptTagSet;
  readonly Enums: {
    readonly hmiReadType: { readonly hmiReadCache: 0; readonly hmiReadDirect: 1 };
    readonly hmiWriteType: { readonly hmiWriteNoWait: 0; readonly hmiWriteWait: 1 };
  };
  readonly SysFct: Readonly<Record<
    "SetTagValue" | "SetBitInTag" | "ResetBitInTag" | "InvertBitInTag" | "IncreaseTag" |
    "DecreaseTag" | "ShiftAndMask" | "UpdateTag", (...args: unknown[]) => number
  >> & { ChangeDBName(...args: unknown[]): Promise<never> };
};

interface ScriptUi {
  readonly SysFct: {
    ChangeScreen(screen: string, window: string): number;
    OpenScreenInPopup(name: string, screen: string, toggleOpen: boolean, caption: string,
      left: number, top: number, hideCloseButton: boolean, parentScreenPath?: string): number;
    ClosePopup(path: string): number;
    SetLanguage(lcid: number): number;
    SetFocusOnElement(path: string): number;
    LogOff(): number;
  };
  readonly UserManagement: { readonly SysFct: { ShowLoginDialog(): number } };
  readonly RootWindow: { InteractiveZooming: boolean };
}

interface ScriptHmiRuntime {
  readonly Tags: ScriptTags;
  readonly UI: ScriptUi;
  readonly UserManagement: { HasUserRole(roleName: string): boolean };
  readonly Math: {
    RGB(red: number, green: number, blue: number, alpha?: number): number;
    RGBWeb(rgb: number, alpha?: number): number;
  };
  readonly Timers: {
    SetTimeout(callback: () => unknown, delay: number): number;
    SetInterval(callback: () => unknown, delay: number): number;
    ClearTimeout(id: number): void;
    ClearInterval(id: number): void;
  };
  Trace(message: unknown, severity?: number): void;
  GetDetailedErrorDescription(code: number): string;
}

export interface ScriptRuntimeLease {
  readonly effects: ScriptRuntimeEffects;
  readonly close: () => void;
}

export interface ScriptRuntimeContext {
  readonly globals: {
    readonly Tags: ScriptTags;
    readonly UI: ScriptUi;
    readonly HMIRuntime: ScriptHmiRuntime;
    readonly Screen: unknown;
    readonly Faceplate: {
      readonly Properties: ScriptFaceplateProperties;
      readonly Items: unknown;
      RaiseEvent(name: string, params?: RaisedInterfaceEvent["params"]): void;
    };
    readonly Item: unknown;
  };
  itemArgument(nodeId: string): unknown;
  triggerDataArgument(tags: readonly ScriptTriggerTag[]): ScriptTriggerDataSet;
  begin(slice: ScriptRuntimeSlice): ScriptRuntimeLease;
  run<T>(slice: ScriptRuntimeSlice, callback: () => T): ScriptRuntimeResult<T>;
}

interface ScriptTriggerDataItem {
  readonly Name: string;
  readonly Value: TagValue | undefined;
  readonly HasChanged: boolean;
  readonly QualityCode: number;
  readonly TimeStamp: Date | 0;
}

interface ScriptTriggerDataSet {
  (key: string | number): ScriptTriggerDataItem | undefined;
  readonly Count: number;
  Item(key: string | number): ScriptTriggerDataItem | undefined;
}

export interface ScriptTimerRequest {
  readonly callback: () => unknown;
  readonly delay: number;
  readonly repeat: boolean;
  readonly slice: ScriptRuntimeSlice;
  readonly context: ScriptRuntimeContext;
}

interface RuntimeOptions {
  readonly store: TagStore;
  readonly commitWrites?: (writes: readonly PlannedScalarWrite[]) => void;
  readonly timestampOf?: (ref: TagRef) => number | undefined;
  readonly schedule?: (timer: ScriptTimerRequest) => number;
  readonly clearTimer?: (id: number, context: ScriptRuntimeContext) => void;
}

interface MemberHandlers {
  readonly read?: Readonly<Record<string, () => unknown>>;
  readonly write?: Readonly<Record<string, (value: unknown) => void>>;
  readonly call?: Readonly<Record<string, (...args: unknown[]) => unknown>>;
}

export class ScriptApiGap extends Error {
  constructor(readonly path: string) {
    super(`Script API is unavailable: ${path}`);
    this.name = "ScriptApiGap";
  }
}

function numericValue(value: unknown): bigint | undefined {
  return typeof value === "bigint" ? value :
    typeof value === "number" && !Number.isSafeInteger(value) ? undefined : integerValue(value);
}

function checkedNumber(value: unknown, maximum: number): number {
  if (typeof value !== "number" || !Number.isInteger(value) || value < 0 || value > maximum) {
    throw new TypeError(`Expected an integer from 0 to ${maximum}.`);
  }
  return value;
}

function packedColor(channel: unknown, alpha: unknown): number {
  return (checkedNumber(channel, 0xff_ffff) | (checkedNumber(alpha, 0xff) << 24)) >>> 0;
}

function normalizedTagSet(input: unknown): { name: string; initial?: unknown }[] {
  const entries = Array.isArray(input) ? input as readonly unknown[] : [input];
  return entries.map((entry) => {
    if (typeof entry === "string") return { name: entry };
    if (Array.isArray(entry)) {
      const [name, initial] = entry as readonly unknown[];
      if (entry.length === 2 && typeof name === "string") return { name, initial };
    }
    throw new TypeError("Expected a tag name or a list of tag names.");
  });
}

export function createScriptRuntime(options: RuntimeOptions) {
  const commitWrites = options.commitWrites ?? ((writes) => options.store.applyPlannedScalarWrites(writes));
  return {
    createContext(kind: ScriptApiContext): ScriptRuntimeContext {
      let active: ActiveScriptLease | undefined;
      const handles = new WeakMap<object, string>();
      const namespaces = new Map<string, object>();

      function current() {
        if (!active) throw new Error("Script API requires an active invocation.");
        return active;
      }

      function trackProblem(code: string, message: string): void {
        append(current().effects.problems, { code, message });
      }

      function tagName(name: unknown): string {
        return typeof name === "string" ? name :
          (typeof name === "object" && name !== null ? handles.get(name) : undefined) ?? "";
      }

      function tagSample(name: string): StoreTagSample | undefined {
        const { slice } = current();
        const sample = options.store.read({ scope: slice.scope, path: name });
        if (!sample) {
          trackProblem("unresolved-tag", `Tag ${JSON.stringify(name)} is unavailable.`);
          return undefined;
        }
        if (isArrayTag(sample.value, sample.dataType)) {
          trackProblem("invalid-tag-value", `Read an array element of ${JSON.stringify(name)}.`);
          return undefined;
        }
        return sample;
      }

      function readTag(name: string, includePending = false): StoreTagSample | undefined {
        const sample = tagSample(name);
        if (!sample) return undefined;
        const { effects, pendingValues } = current();
        append(effects.reads, name === sample.ref.path ? sample.ref : { ...sample.ref, accessPath: name });
        const pending = includePending ? apply(pendingGet, pendingValues, [sample.ref]) : undefined;
        if (pending !== undefined) return { ...sample, value: pending };
        return typeof sample.value === "object" ? { ...sample, value: clone(sample.value) } : sample;
      }

      function writeTag(name: string, value: unknown, writeType?: 0 | 1): { code: number; description: string } {
        const { slice, effects, pendingWrites, pendingValues } = current();
        const ref = { scope: slice.scope, path: name };
        const plan = options.store.planScalarWrite(ref, typeof value === "bigint" ? value.toString() : value);
        if (!plan.ok) {
          if (plan.reason === "missing") {
            trackProblem("unresolved-tag", plan.error);
            return { code: errorCode.missing, description: plan.error };
          }
          if (plan.reason === "conversion" && writeType === 0) {
            trackProblem("tag-write-conversion-ignored", plan.error);
            return { code: errorCode.ok, description: "" };
          }
          trackProblem("invalid-tag-value", plan.error);
          if (plan.reason === "conversion" && writeType === 1) {
            return { code: errorCode.conversion, description: conversionDescription };
          }
          return { code: errorCode.invalid, description: plan.error };
        }
        const before = options.store.read(plan.ref);
        if (!before || typeof before.value === "object") throw new Error("Planned script write requires a scalar tag.");
        // The store returns the same canonical leaf ref for aliases and device paths.
        const previousValue = apply(pendingGet, pendingValues, [plan.ref]) ?? before.value;
        const effect = { path: name, ref: plan.ref, previousValue, value: plan.value };
        append(effects.writes, effect);
        append(pendingWrites, effect);
        apply(pendingSet, pendingValues, [plan.ref, plan.value]);
        return { code: errorCode.ok, description: "" };
      }

      function flushWrites(lease: ActiveScriptLease): void {
        const { pendingWrites } = lease;
        if (pendingWrites.length === 0) return;
        commitWrites(pendingWrites);
        pendingWrites.length = 0;
        lease.pendingValues = new PendingValues();
      }

      function commitSystemWrite(code: number): number {
        if (code === errorCode.ok) flushWrites(current());
        return code;
      }

      function readTypeOrCache(readType: unknown, method: string): 0 | 1 {
        if (readType === 0 || readType === 1) return readType;
        trackProblem("invalid-tag-value", `${method} received an unsupported read type; using hmiReadCache.`);
        return 0;
      }

      function unsupported(path: string, outcome: "error-code" | "never-settles") {
        trackProblem("not-simulated", `${path} is not simulated.`);
        return outcome === "never-settles" ? new RuntimePromise<never>(() => {}) : errorCode.offline;
      }

      function unavailable(path: string): never {
        throw new ScriptApiGap(path);
      }

      function childPath(path: string, key: PropertyKey): string {
        // A computed JS property is one key. It cannot spell several approved API members.
        if (typeof key !== "string" || !/^[a-zA-Z_$][a-zA-Z_$0-9]*$/.test(key)) {
          return unavailable(`${path}[${String(key)}]`);
        }
        return canonicalScriptApiPath(`${path}.${key}`);
      }

      function admits(path: string, operation: ScriptApiOperation): boolean {
        const { classification } = classifyScriptApi(path, operation, kind);
        return classification === "tier1" || classification === "simulated-user" || classification === "not-simulated";
      }

      function makeObject(path: string, handlers: MemberHandlers = {}): object {
        const call = (member: string, args: unknown[]) => {
          current();
          const rule = classifyScriptApi(member, "call", kind);
          if (rule.offlineResult) return unsupported(member, rule.offlineResult);
          const handler = handlers.call?.[member] ?? rootHandlers.call?.[member];
          return admits(member, "call") && handler ? handler(...args) : unavailable(member);
        };
        const target = admits(path, "call") ? (...args: unknown[]) => call(path, args) :
          Object.create(null) as object;
        Object.setPrototypeOf(target, null);
        return new Proxy(target, {
          get(_target, key) {
            const member = childPath(path, key);
            const rule = classifyScriptApi(member, "read", kind);
            if (rule.constant !== undefined) return rule.constant;
            if (rule.namespace) return namespace(member);
            if (admits(member, "read")) {
              const getter = handlers.read?.[member];
              return getter ? getter() : unavailable(member);
            }
            if (admits(member, "call")) return makeObject(member, handlers);
            return unavailable(member);
          },
          set(_target, key, value: unknown) {
            const member = childPath(path, key);
            const handler = handlers.write?.[member] ?? rootHandlers.write?.[member];
            if (!admits(member, "write") || !handler) return unavailable(member);
            handler(value);
            return true;
          },
          defineProperty: () => false,
          setPrototypeOf: () => false,
          preventExtensions: () => false,
        });
      }

      function namespace(path: string): object {
        const known = namespaces.get(path);
        if (known) return known;
        const created = path === "Faceplate.Properties" ? makeFaceplateProperties() : makeObject(path);
        namespaces.set(path, created);
        return created;
      }

      function makeFaceplateProperties(): object {
        const fail = (_target: object, key: PropertyKey) => unavailable(`Faceplate.Properties[${String(key)}]`);
        // Interface names are exact keys. They can contain spaces or dots without extending an API path.
        return new Proxy(create(null) as object, {
          get(target, key) {
            const properties = current().slice.faceplateProperties;
            if (typeof key !== "string" || !properties || !own(properties, key) ||
                !admits("Faceplate.Properties.*", "read")) return fail(target, key);
            return readonlyFaceplateValue(properties[key]);
          },
          has(_target, key) {
            const properties = current().slice.faceplateProperties;
            return typeof key === "string" && properties !== undefined && own(properties, key);
          },
          set: fail,
          defineProperty: fail,
          deleteProperty: fail,
          setPrototypeOf: () => false,
          preventExtensions: () => false,
        });
      }
      function makeItem(path: string, resolveItem: () => ScriptItemViewEntry | undefined): object {
        const reads = create(null) as Record<string, () => ScriptItemValue | undefined>;
        const writes = create(null) as Record<string, (value: unknown) => void>;
        reads[`${path}.Name`] = () => resolveItem()?.name ?? unavailable(`${path}.Name`);
        for (let index = 0; index < scriptItemFields.length; index++) {
          const property = scriptItemFields[index];
          if (property === undefined) continue;
          const member = `${path}.${property}`;
          reads[member] = () => {
            const item = resolveItem();
            if (!item || !own(item.values, property)) return unavailable(member);
            return item.values[property];
          };
          writes[member] = (value) => {
            const item = resolveItem();
            const itemWrites = current().effects.itemWrites;
            if (!item || !itemWrites || !apply(nativeIncludes, item.writable, [property])) return unavailable(member);
            const canonical = normalizeScriptItemWrite(property, value);
            if (canonical === undefined) {
              if (property === "StartType" || property === "EndType") {
                trackProblem("invalid-line-end-write", `Kept the previous value of ${member}.`);
                return;
              }
              throw new TypeError(`Invalid value for ${member}.`);
            }
            item.values[property] = canonical;
            append(itemWrites, { nodeId: item.nodeId, property, value: canonical });
          };
        }
        return makeObject(path, { read: reads, write: writes });
      }
      function namedItem(path: string, name: unknown): object {
        const item = typeof name === "string" ? current().slice.items?.named(name) : undefined;
        if (!item) {
          return unavailable(`${path}[${String(name)}]`);
        }
        return boundItem(path, item.nodeId);
      }
      function boundItem(path: string, nodeId: string): object {
        const { placementId, scope } = current().slice;
        return makeItem(path, () => {
          const slice = current().slice;
          if (slice.placementId !== placementId || (placementId === undefined && slice.scope !== scope)) return undefined;
          return slice.items?.node(nodeId);
        });
      }

      function triggerDataArgument(tags: readonly ScriptTriggerTag[]): ScriptTriggerDataSet {
        const byName = create(null) as Record<string, ScriptTriggerDataItem | undefined>;
        const rows: ScriptTriggerDataItem[] = [];
        for (let index = 0; index < tags.length; index++) {
          const tag = tags[index];
          if (!tag) continue;
          const row = makeObject("TriggerDataSet.Item()", { read: {
            "TriggerDataSet.Item().Name": () => tag.name,
            "TriggerDataSet.Item().Value": () => typeof tag.value === "object" ? clone(tag.value) : tag.value,
            "TriggerDataSet.Item().HasChanged": () => tag.changed,
            "TriggerDataSet.Item().QualityCode": () => tag.value === undefined ? 0 : goodQuality,
            "TriggerDataSet.Item().TimeStamp": () => tag.value === undefined || tag.timeStamp === undefined
              ? 0 : new RuntimeDate(tag.timeStamp),
          } }) as ScriptTriggerDataItem;
          append(rows, row);
          byName[tag.name] = row;
        }
        const item = (key: unknown) => typeof key === "string" ? byName[key] :
          typeof key === "number" && Number.isSafeInteger(key) && key >= 0 ? rows[key] : undefined;
        return makeObject("TriggerDataSet", { read: { "TriggerDataSet.Count": () => rows.length },
          call: { TriggerDataSet: item, "TriggerDataSet.Item": item } }) as ScriptTriggerDataSet;
      }

      function makeTag(name: string, initial?: unknown): ScriptTag {
        let value: unknown = initial;
        let quality = 0;
        let timestamp: Date | 0 = 0;
        let status: number = errorCode.ok;
        let description = "";
        const tag = makeObject("Tags()", {
          read: {
            "Tags().Name": () => name,
            "Tags().Value": () => value,
            "Tags().Quality": () => quality,
            "Tags().QualityCode": () => quality,
            "Tags().TimeStamp": () => timestamp,
            "Tags().LastError": () => status,
            "Tags().ErrorDescription": () => description,
          },
          write: { "Tags().Value": (newValue) => { value = newValue; } },
          call: {
            "Tags().Read": (readType = 0) => {
              if (readTypeOrCache(readType, "Tags().Read") === 1) flushWrites(current());
              const sample = readTag(name);
              value = sample?.value;
              quality = sample ? goodQuality : 0;
              timestamp = sample ? new RuntimeDate(options.timestampOf?.(sample.ref) ?? current().slice.startTime) : 0;
              status = sample ? errorCode.ok : errorCode.missing;
              description = sample ? "" : `Tag ${JSON.stringify(name)} could not be read.`;
              return value;
            },
            "Tags().Write": (newValue, writeType = 0) => {
              if (newValue !== undefined) value = newValue;
              if (writeType !== 0 && writeType !== 1) {
                trackProblem("invalid-tag-value", "Tags().Write received an unsupported write type; using hmiWriteNoWait.");
              }
              ({ code: status, description } = writeTag(name, value, writeType === 1 ? 1 : 0));
              if (writeType === 1) flushWrites(current());
              return status;
            },
          },
        }) as ScriptTag;
        handles.set(tag, name);
        return tag;
      }

      function makeTagSet(initial?: unknown): ScriptTagSet {
        const tags = new Map<string, ScriptTag>();
        function add(input: unknown): ScriptTag[] {
          return normalizedTagSet(input).map(({ name, initial }) => {
            const tag = tags.get(name) ?? makeTag(name, initial);
            if (initial !== undefined) tag.Value = initial;
            tags.set(name, tag);
            return tag;
          });
        }
        function item(key: unknown): ScriptTag | undefined {
          return typeof key === "string" ? tags.get(key) :
            typeof key === "number" && Number.isInteger(key) && key >= 0 ? Array.from(tags.values())[key] : undefined;
        }
        if (initial !== undefined) add(initial);
        return makeObject("Tags.CreateTagSet()", {
          read: { "Tags.CreateTagSet().Count": () => tags.size },
          call: {
            "Tags.CreateTagSet()": item,
            "Tags.CreateTagSet().Item": item,
            "Tags.CreateTagSet().Add": add,
            "Tags.CreateTagSet().Remove": (input) => {
              for (const { name } of normalizedTagSet(input)) tags.delete(name);
            },
            "Tags.CreateTagSet().Read": (readType = 0) => {
              const mode = readTypeOrCache(readType, "TagSet.Read");
              for (const tag of tags.values()) tag.Read(mode);
            },
            "Tags.CreateTagSet().Write": () => {
              for (const tag of tags.values()) tag.Write();
            },
          },
        }) as ScriptTagSet;
      }

      function invalidTagOperation(path: string, message: string): number {
        trackProblem("invalid-tag-value", `${path}: ${message}`);
        return errorCode.invalid;
      }

      function changeBit(input: unknown, bit: unknown, operation: "set" | "reset" | "invert"): number {
        const name = tagName(input);
        const sample = readTag(name, true);
        if (!sample) return errorCode.missing;
        const type = scalarType(sample.dataType);
        const width = type === "bool" ? 1 : integerWidth(type);
        const value = numericValue(sample.value);
        if (!width || /^(?:usint|uint|udint|ulint)$/.test(type) || value === undefined ||
            typeof bit !== "number" || !Number.isInteger(bit) || bit < 0 || bit >= Math.abs(width)) {
          return invalidTagOperation(name, "Bit number or tag type is not supported.");
        }
        const mask = 1n << BigInt(bit);
        const updated = operation === "set" ? value | mask : operation === "reset" ? value & ~mask : value ^ mask;
        const stored = type === "bool" ? updated !== 0n :
          width < 0 ? BigInt.asUintN(-width, updated) : BigInt.asIntN(width, updated);
        return writeTag(name, stored).code;
      }

      function changeNumber(input: unknown, amount: unknown, direction: 1 | -1): number {
        const name = tagName(input);
        const sample = readTag(name, true);
        if (!sample) return errorCode.missing;
        const type = scalarType(sample.dataType);
        if (isRealType(type)) {
          const start = numberValue(sample.value);
          const delta = typeof amount === "boolean" ? undefined : numberValue(amount);
          if (start !== undefined && delta !== undefined) return writeTag(name, start + direction * delta).code;
        }
        if (integerWidth(type) && !/^(?:byte|word|dword|lword)$/.test(type)) {
          const start = numericValue(sample.value);
          const delta = typeof amount === "boolean" ? undefined : numericValue(amount);
          if (start !== undefined && delta !== undefined) return writeTag(name, start + BigInt(direction) * delta).code;
        }
        return invalidTagOperation(name, "Expected numerical tag and increment values.");
      }

      function shiftAndMask(source: unknown, target: unknown, shift: unknown, mask: unknown): number {
        const from = readTag(tagName(source), true);
        const name = tagName(target);
        // The destination is type-checked but its value is not part of the calculation.
        const to = tagSample(name);
        if (!from || !to) return errorCode.missing;
        const fromWidth = integerWidth(from.dataType);
        const toWidth = integerWidth(to.dataType);
        const value = numericValue(from.value);
        const bitMask = typeof mask === "boolean" ? undefined : numericValue(mask);
        if (!fromWidth || !toWidth || Math.abs(fromWidth) !== Math.abs(toWidth) || value === undefined ||
            typeof shift !== "number" || !Number.isInteger(shift) || Math.abs(shift) >= Math.abs(toWidth) ||
            bitMask === undefined || bitMask < 0n || bitMask >= (1n << BigInt(Math.min(Math.abs(toWidth), 32)))) {
          return invalidTagOperation(name, "Width, shift count or mask is invalid.");
        }
        const bits = BigInt.asUintN(Math.abs(fromWidth), value);
        const shifted = shift < 0 ? bits << BigInt(-shift) : bits >> BigInt(shift);
        const updated = shifted & bitMask;
        return writeTag(name, toWidth < 0 ? updated : BigInt.asIntN(toWidth, updated)).code;
      }

      function schedule(callback: unknown, delay: unknown, repeat: boolean): number {
        if (typeof callback !== "function") throw new TypeError("Expected a timer callback.");
        if (!options.schedule) return unavailable(`HMIRuntime.Timers.Set${repeat ? "Interval" : "Timeout"}`);
        return options.schedule({ callback: callback as () => unknown, delay: checkedNumber(delay, 0xffff_ffff), repeat,
          slice: current().slice, context });
      }

      function clearTimer(id: unknown, repeat: boolean): void {
        if (!options.clearTimer) unavailable(`HMIRuntime.Timers.Clear${repeat ? "Interval" : "Timeout"}`);
        options.clearTimer(checkedNumber(id, 0x7fff_ffff), context);
      }

      function recordUiEffect(method: string, effect: unknown): number {
        if (!isScriptUiEffect(effect)) {
          trackProblem("invalid-ui-arguments", `${method} received invalid arguments.`);
          return errorCode.invalid;
        }
        append(current().effects.ui, effect);
        return errorCode.ok;
      }

      const rootHandlers: MemberHandlers = { call: {
        Tags: (name) => makeTag(tagName(name)),
        "Tags.Item": (name) => makeTag(tagName(name)),
        "Tags.CreateTagSet": makeTagSet,
        "Tags.SysFct.SetTagValue": (name, value) => commitSystemWrite(writeTag(tagName(name), value).code),
        "Tags.SysFct.SetBitInTag": (name, bit) => commitSystemWrite(changeBit(name, bit, "set")),
        "Tags.SysFct.ResetBitInTag": (name, bit) => commitSystemWrite(changeBit(name, bit, "reset")),
        "Tags.SysFct.InvertBitInTag": (name, bit) => commitSystemWrite(changeBit(name, bit, "invert")),
        "Tags.SysFct.IncreaseTag": (name, amount) => commitSystemWrite(changeNumber(name, amount, 1)),
        "Tags.SysFct.DecreaseTag": (name, amount) => commitSystemWrite(changeNumber(name, amount, -1)),
        "Tags.SysFct.ShiftAndMask": (source, target, shift, mask) =>
          commitSystemWrite(shiftAndMask(source, target, shift, mask)),
        "HMIRuntime.Trace": (message, severity = 0) => {
          const time = traceTime();
          append(current().effects.traces, { message: String(message), severity: checkedNumber(severity, 4), time });
        },
        "HMIRuntime.GetDetailedErrorDescription": (code) => {
          if (typeof code !== "number") return "Unknown error code.";
          if (code === errorCode.conversion) return conversionDescription;
          return errorDescriptions[code] ?? `Unknown error code ${code}.`;
        },
        "HMIRuntime.Math.RGB": (red, green, blue, alpha = 0xff) =>
          packedColor((checkedNumber(red, 0xff) << 16) | (checkedNumber(green, 0xff) << 8) | checkedNumber(blue, 0xff), alpha),
        "HMIRuntime.Math.RGBWeb": (rgb, alpha = 0xff) => packedColor(rgb, alpha),
        "HMIRuntime.Timers.SetTimeout": (callback, delay) => schedule(callback, delay, false),
        "HMIRuntime.Timers.SetInterval": (callback, delay) => schedule(callback, delay, true),
        "HMIRuntime.Timers.ClearTimeout": (id) => clearTimer(id, false),
        "HMIRuntime.Timers.ClearInterval": (id) => clearTimer(id, true),
        "HMIRuntime.UI.SysFct.ChangeScreen": (screen, window) =>
          recordUiEffect("ChangeScreen", { kind: "changeScreen", screen, window }),
        "HMIRuntime.UI.SysFct.OpenScreenInPopup": (name, screen, toggleOpen, caption, left, top, hideCloseButton, parentScreenPath) =>
          recordUiEffect("OpenScreenInPopup", { kind: "openPopup", name, screen, toggleOpen, caption, left, top,
            hideCloseButton, ...(parentScreenPath === undefined ? {} : { parentScreenPath }) }),
        "HMIRuntime.UI.SysFct.ClosePopup": (path) => recordUiEffect("ClosePopup", { kind: "closePopup", path }),
        "HMIRuntime.UI.SysFct.SetLanguage": (lcid) => recordUiEffect("SetLanguage", { kind: "language", lcid }),
        "HMIRuntime.UI.SysFct.SetFocusOnElement": (path) => recordUiEffect("SetFocusOnElement", { kind: "focus", path }),
        "HMIRuntime.UserManagement.HasUserRole": (roleName) => {
          if (typeof roleName !== "string" || roleName.length === 0) return false;
          const user = options.store.simulatedUser;
          return user === undefined ||
            (apply(nativeTrim, user.name, []).length > 0 && apply(nativeIncludes, user.roles, [roleName]));
        },
        "HMIRuntime.UI.SysFct.LogOff": () => {
          const code = recordUiEffect("LogOff", { kind: "logout" });
          if (code === errorCode.ok) options.store.setSimulatedUser({ name: "", roles: [] });
          return code;
        },
        "HMIRuntime.UI.UserManagement.SysFct.ShowLoginDialog": () => recordUiEffect("ShowLoginDialog", { kind: "login" }),
        "Screen.Items": (name) => namedItem("Screen.Items()", name),
        "Screen.Items.Item": (name) => namedItem("Screen.Items()", name),
        "Faceplate.Items": (name) => namedItem("Faceplate.Items()", name),
        "Faceplate.Items.Item": (name) => namedItem("Faceplate.Items()", name),
        "Faceplate.RaiseEvent": (name, params = {}) => {
          const events = current().effects.raisedEvents!;
          if (events.length >= raisedEventLimit) {
            throw new Error(`Faceplate.RaiseEvent exceeded the limit of ${raisedEventLimit} events per script slice.`);
          }
          const event: unknown = { name, params: clone(params) };
          if (!isRaisedInterfaceEvent(event)) {
            trackProblem("invalid-interface-event", "Faceplate.RaiseEvent received invalid arguments.");
            return;
          }
          append(events, event);
        },
      }, write: {
        "HMIRuntime.UI.RootWindow.InteractiveZooming": (value) => {
          if (typeof value !== "boolean") {
            trackProblem("invalid-ui-arguments", "InteractiveZooming requires a Boolean value.");
          } else {
            trackProblem("ui-call-ignored", "InteractiveZooming is ignored by the simulator.");
          }
        },
      } };

      function begin(slice: ScriptRuntimeSlice): ScriptRuntimeLease {
        if (active) throw new Error("A script invocation is already active.");
        const effects: ActiveScriptEffects = { reads: [], writes: [], traces: [], problems: [], ui: [],
          ...(kind === "faceplate" && { raisedEvents: [] }),
          ...(slice.items ? { itemWrites: [] } : {}) };
        const lease: ActiveScriptLease = { slice, effects, pendingWrites: [], pendingValues: new PendingValues() };
        active = lease;
        return { effects, close: () => {
          if (active !== lease) return;
          try { flushWrites(lease); }
          finally { active = undefined; }
        } };
      }

      const context: ScriptRuntimeContext = {
        globals: {
          Tags: namespace("Tags") as ScriptTags,
          UI: namespace("HMIRuntime.UI") as ScriptUi,
          HMIRuntime: namespace("HMIRuntime") as ScriptHmiRuntime,
          Screen: makeObject("Screen", { read: {
            "Screen.Name": () => current().slice.items?.screenName ?? unavailable("Screen.Name"),
          } }),
          Faceplate: namespace("Faceplate") as ScriptRuntimeContext["globals"]["Faceplate"],
          Item: makeItem("Item", () => current().slice.items?.item),
        },
        itemArgument: (nodeId) => boundItem("Item", nodeId),
        triggerDataArgument,
        begin,
        run<T>(slice: ScriptRuntimeSlice, callback: () => T): ScriptRuntimeResult<T> {
          const { effects, close } = begin(slice);
          try {
            return { ok: true, value: callback(), effects };
          } catch (error) {
            return { ok: false, error, effects };
          } finally {
            close();
          }
        },
      };
      return context;
    },
  };
}
