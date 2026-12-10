import type { ScriptApiContext } from "./scriptApi";
import type { ScriptRuntimeResult } from "./scriptRuntime";
import type { ScriptTagDelta, ScriptTagSnapshot } from "./scriptTagMirror";

export interface ScriptInvocation {
  readonly contextId: string;
  readonly moduleId: string;
  readonly kind: Exclude<ScriptApiContext, "global">;
  readonly scope: string;
  readonly exportName: string;
  readonly args?: readonly unknown[];
}

export type ScriptEffects = ScriptRuntimeResult<unknown>["effects"];

export type ScriptInvocationReport =
  | { ok: true; value: unknown; effects: ScriptEffects }
  | { ok: false; message: string; effects: ScriptEffects };

export interface ScriptTimerOrigin {
  readonly contextId: string;
  readonly scope: string;
  readonly timerId: number;
}

export interface ScriptTimerReport extends ScriptTimerOrigin {
  readonly result: ScriptInvocationReport;
}

export type ScriptCommand =
  | { kind: "load"; moduleId: string; url: string; dependencies: readonly string[]; dynamicDependencies: readonly string[] }
  | { kind: "instantiate"; moduleId: string; contextId: string }
  | { kind: "invoke"; contextId: string; exportName: string; args: readonly unknown[] }
  | { kind: "initialize"; snapshot: ScriptTagSnapshot }
  | { kind: "synchronize"; update: ScriptTagDelta }
  | { kind: "invoke-script"; invocation: ScriptInvocation }
  | { kind: "drop-context"; contextId: string };

export type ScriptWorkerRequest = ScriptCommand & { id: number };

export type ScriptWorkerReply =
  | { kind: "result"; id: number; value: unknown }
  | { kind: "error"; id: number; message: string }
  | { kind: "timer-begin"; origin: ScriptTimerOrigin }
  | { kind: "timer-done"; report: ScriptTimerReport };
