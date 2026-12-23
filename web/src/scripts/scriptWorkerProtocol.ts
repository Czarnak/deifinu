import type { TagValue } from "../render/bindings/evaluate";
import type { ScriptApiContext } from "./scriptApi";
import type { ScriptItemValue } from "./scriptItemValues";
import type { ScriptRuntimeResult } from "./scriptRuntime";
import type { ScriptTagDelta, ScriptTagSnapshot } from "./scriptTagMirror";

export function isScriptTraceTime(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) &&
    Math.abs(value) <= 8_640_000_000_000_000;
}

export interface ScriptItemSnapshot {
  readonly nodeId: string;
  readonly name: string;
  readonly named?: false;
  readonly values: Readonly<Record<string, ScriptItemValue | undefined>>;
  readonly writable: readonly string[];
}

export interface ScriptItemsSnapshot {
  readonly screenName?: string;
  readonly itemId?: string;
  readonly items: readonly ScriptItemSnapshot[];
}

export interface ScriptItemWrite {
  readonly nodeId: string;
  readonly property: string;
  readonly value: ScriptItemValue;
}

type InterfaceScalar = string | number | boolean;

// A single script slice can otherwise expand into an unbounded number of
// separate parent invocations, each with a fresh worker timeout.
export const raisedEventLimit = 64;

/** Source and destination are supplied by the session, never by the script. */
export interface RaisedInterfaceEvent {
  readonly name: string;
  readonly params: Readonly<Record<string, InterfaceScalar | readonly InterfaceScalar[]>>;
}

export type ScriptUiEffect =
  | { readonly kind: "changeScreen"; readonly screen: string; readonly window: string }
  | { readonly kind: "openPopup"; readonly name: string; readonly screen: string; readonly toggleOpen: boolean;
    readonly caption: string; readonly left: number; readonly top: number; readonly hideCloseButton: boolean;
    readonly parentScreenPath?: string }
  | { readonly kind: "closePopup"; readonly path: string }
  | { readonly kind: "language"; readonly lcid: number }
  | { readonly kind: "login" }
  | { readonly kind: "logout" }
  | { readonly kind: "focus"; readonly path: string };

const own = Object.hasOwn;
const keys = Reflect.ownKeys;
const isArray = Array.isArray;
const isInteger = Number.isInteger;
const isFiniteNumber = Number.isFinite;
const prototypeOf = Object.getPrototypeOf;
const popupFields = ["kind", "name", "screen", "toggleOpen", "caption", "left", "top", "hideCloseButton"];

function exactKeys(value: object, required: readonly string[], optional?: string): boolean {
  const optionalCount = optional !== undefined && own(value, optional) ? 1 : 0;
  if (keys(value).length !== required.length + optionalCount) return false;
  for (let index = 0; index < required.length; index++) {
    if (!own(value, required[index]!)) return false;
  }
  return true;
}

function integerBetween(value: unknown, min: number, max: number): value is number {
  return typeof value === "number" && isInteger(value) && value >= min && value <= max;
}

function interfaceScalar(value: unknown): boolean {
  return typeof value === "boolean" || typeof value === "string" ||
    (typeof value === "number" && isFiniteNumber(value));
}

export function isRaisedInterfaceEvent(effect: unknown): effect is RaisedInterfaceEvent {
  if (!effect || typeof effect !== "object" || !exactKeys(effect, ["name", "params"])) return false;
  const { name, params } = effect as Record<string, unknown>;
  if (typeof name !== "string" || !name || !params || typeof params !== "object" ||
      (prototypeOf(params) !== Object.prototype && prototypeOf(params) !== null)) return false;
  for (const key of keys(params)) {
    if (typeof key !== "string") return false;
    const value = (params as Record<string, unknown>)[key];
    if (isArray(value)) {
      for (let i = 0; i < value.length; i++) {
        if (!own(value, i) || !interfaceScalar(value[i])) return false;
      }
    } else if (!interfaceScalar(value)) return false;
  }
  return true;
}

export function isRaisedEventBatch(value: unknown): value is RaisedInterfaceEvent[] {
  if (!isArray(value) || value.length > raisedEventLimit) return false;
  for (let i = 0; i < value.length; i++) {
    if (!own(value, i) || !isRaisedInterfaceEvent(value[i])) return false;
  }
  return true;
}

export function isScriptUiEffect(effect: unknown): effect is ScriptUiEffect {
  if (typeof effect !== "object" || effect === null || isArray(effect) || !own(effect, "kind")) return false;
  const value = effect as Readonly<Record<string, unknown>>;
  switch (value.kind) {
    case "changeScreen":
      return exactKeys(value, ["kind", "screen", "window"]) &&
        typeof value.screen === "string" && typeof value.window === "string";
    case "openPopup":
      return exactKeys(value, popupFields, "parentScreenPath") &&
        typeof value.name === "string" && typeof value.screen === "string" && typeof value.caption === "string" &&
        typeof value.toggleOpen === "boolean" && typeof value.hideCloseButton === "boolean" &&
        integerBetween(value.left, -0x8000_0000, 0x7fff_ffff) && integerBetween(value.top, -0x8000_0000, 0x7fff_ffff) &&
        (!own(value, "parentScreenPath") || typeof value.parentScreenPath === "string");
    case "closePopup":
    case "focus":
      return exactKeys(value, ["kind", "path"]) && typeof value.path === "string";
    case "language":
      return exactKeys(value, ["kind", "lcid"]) && integerBetween(value.lcid, 0, 0xffff_ffff);
    case "login":
    case "logout":
      return exactKeys(value, ["kind"]);
    default:
      return false;
  }
}

export interface ScriptTriggerTag {
  readonly name: string;
  readonly value: TagValue | undefined;
  readonly changed: boolean;
  readonly timeStamp: number | undefined;
}

export type ScriptFaceplateProperties = Readonly<Record<string, TagValue | undefined>>;

export interface ScriptInvocation {
  readonly contextId: string;
  readonly moduleId: string;
  readonly kind: Exclude<ScriptApiContext, "global">;
  readonly scope: string;
  readonly placementId?: string;
  readonly faceplateProperties?: ScriptFaceplateProperties;
  readonly exportName: string;
  /** Stable diagnostic target within this context. */
  readonly targetId?: string;
  readonly items?: ScriptItemsSnapshot;
  readonly triggerData?: readonly ScriptTriggerTag[];
  /** Excludes the item and tag dataset when sent as snapshots. */
  readonly args?: readonly unknown[];
  readonly kindOfEntry?: "trigger";
}

export type ScriptEffects = ScriptRuntimeResult<unknown>["effects"];

export type ScriptInvocationReport =
  // Only trigger foregrounds and the continuation that delivers their Promise result carry a result state.
  | { ok: true; value: unknown; effects: ScriptEffects; resultState?: "pending" | "settled" }
  | { ok: false; message: string; effects: ScriptEffects };

export interface ScriptSliceOrigin {
  readonly id: number;
  readonly kind: "invoke" | "trigger" | "timer" | "continuation";
  readonly contextId: string;
  readonly moduleId: string;
  readonly exportName: string;
  readonly scope: string;
  readonly placementId?: string;
  readonly targetId?: string;
  readonly source: "script" | "timer";
  readonly requestId?: number;
  /** The originating foreground slice for resumed work. */
  readonly runId?: number;
}

export type ScriptCommand =
  | { kind: "load"; moduleId: string; url: string; dependencies: readonly string[]; dynamicDependencies: readonly string[] }
  | { kind: "instantiate"; moduleId: string; contextId: string }
  | { kind: "invoke"; contextId: string; exportName: string; args: readonly unknown[] }
  | { kind: "initialize"; snapshot: ScriptTagSnapshot }
  | { kind: "synchronize"; update: ScriptTagDelta }
  | { kind: "invoke-script"; invocation: ScriptInvocation }
  | { kind: "pause"; paused: boolean }
  | { kind: "drop-instance"; contextId: string; placementId: string }
  | { kind: "drop-context"; contextId: string };

export type ScriptWorkerRequest = ScriptCommand & { id: number };

/** An ordered fatal error has no request ID. Requests use positive IDs. */
export const scriptWorkerFatalErrorId = 0;

export type ScriptWorkerReply =
  | { kind: "result"; id: number; value: unknown }
  | { kind: "error"; id: number; message: string }
  | { kind: "slice-begin"; origin: ScriptSliceOrigin }
  | { kind: "slice-done"; id: number; report: ScriptInvocationReport };
