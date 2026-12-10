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

export interface ScriptTriggerTag {
  readonly name: string;
  readonly value: TagValue | undefined;
  readonly changed: boolean;
  readonly timeStamp: number | undefined;
}

export interface ScriptInvocation {
  readonly contextId: string;
  readonly moduleId: string;
  readonly kind: Exclude<ScriptApiContext, "global">;
  readonly scope: string;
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
  | { ok: true; value: unknown; effects: ScriptEffects }
  | { ok: false; message: string; effects: ScriptEffects };

export interface ScriptSliceOrigin {
  readonly id: number;
  readonly kind: "invoke" | "trigger" | "timer" | "continuation";
  readonly contextId: string;
  readonly moduleId: string;
  readonly exportName: string;
  readonly scope: string;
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
  | { kind: "drop-context"; contextId: string };

export type ScriptWorkerRequest = ScriptCommand & { id: number };

export type ScriptWorkerReply =
  | { kind: "result"; id: number; value: unknown }
  | { kind: "error"; id: number; message: string }
  | { kind: "slice-begin"; origin: ScriptSliceOrigin }
  | { kind: "slice-done"; id: number; report: ScriptInvocationReport };
