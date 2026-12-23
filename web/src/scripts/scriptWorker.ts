import InlineScriptWorker from "./scriptWorkerBootstrap?worker&inline";
import type { CompiledScriptModule } from "./compileScriptFactory";
import { normalizeScriptItemWrite } from "./scriptItemValues";
import type { ScriptTagDelta, ScriptTagSnapshot } from "./scriptTagMirror";
import { isRaisedEventBatch, isScriptTraceTime, isScriptUiEffect, scriptWorkerFatalErrorId } from "./scriptWorkerProtocol";
import type {
  ScriptCommand, ScriptInvocation, ScriptInvocationReport, ScriptSliceOrigin, ScriptWorkerRequest,
} from "./scriptWorkerProtocol";

export type {
  ScriptFaceplateProperties, ScriptInvocation, ScriptInvocationReport, ScriptItemsSnapshot, ScriptItemSnapshot,
  ScriptItemWrite, ScriptSliceOrigin,
  ScriptTriggerTag, ScriptUiEffect,
} from "./scriptWorkerProtocol";
export { isScriptUiEffect } from "./scriptWorkerProtocol";

const requestTimeoutMs = 2_000;
const watchdogTickMs = 100;
const watchdogLateMs = 250;

export interface ScriptWorkerObserver {
  onBegin?(origin: ScriptSliceOrigin): void;
  onBackgroundReport?(origin: ScriptSliceOrigin, report: ScriptInvocationReport): void;
  onStopped?(error: Error, origin: ScriptSliceOrigin | undefined): void;
}

function watch(expire: () => void): () => void {
  let started = performance.now();
  let scheduled = started;
  function tick() {
    const now = performance.now();
    if (now - scheduled > watchdogTickMs + watchdogLateMs) {
      // The window might have been minimized. Give the worker a fresh active window.
      started = now;
    } else if (now - started >= requestTimeoutMs) {
      expire();
      return;
    }
    scheduled = now;
    timer = window.setTimeout(tick, watchdogTickMs);
  }
  let timer = window.setTimeout(tick, watchdogTickMs);
  return () => window.clearTimeout(timer);
}

export class ScriptWorkerTimeoutError extends Error {
  constructor() {
    super("Script worker exceeded the 2,000 ms time limit.");
    this.name = "ScriptWorkerTimeoutError";
  }
}

interface PendingRequest {
  id: number;
  invocation: ScriptInvocation | undefined;
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
}

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object";
}

function validSliceOrigin(value: unknown): value is ScriptSliceOrigin {
  if (!record(value) || typeof value.id !== "number" || !Number.isSafeInteger(value.id) || value.id <= 0 ||
      typeof value.contextId !== "string" || typeof value.moduleId !== "string" ||
      typeof value.exportName !== "string" || typeof value.scope !== "string" ||
      ("targetId" in value && typeof value.targetId !== "string") ||
      ("placementId" in value && (typeof value.placementId !== "string" || value.placementId.length === 0))) return false;
  if (value.kind === "invoke" || value.kind === "trigger") {
    return !("runId" in value) && value.source === "script" && typeof value.requestId === "number" &&
      Number.isSafeInteger(value.requestId) && value.requestId > 0;
  }
  if ("requestId" in value || typeof value.runId !== "number" || !Number.isSafeInteger(value.runId) ||
      value.runId <= 0 || value.runId >= value.id) return false;
  if (value.kind === "timer") return value.source === "timer";
  return value.kind === "continuation" && (value.source === "script" || value.source === "timer");
}

function validTagRef(value: unknown): boolean {
  return record(value) && typeof value.scope === "string" && typeof value.path === "string";
}

function validTagRead(value: unknown): boolean {
  return record(value) && validTagRef(value) && (!("accessPath" in value) || typeof value.accessPath === "string");
}

function validScalar(value: unknown): boolean {
  return typeof value === "boolean" || typeof value === "string" ||
    (typeof value === "number" && Number.isFinite(value));
}

function validWrite(value: unknown): boolean {
  return record(value) && typeof value.path === "string" && validTagRef(value.ref) &&
    validScalar(value.previousValue) && validScalar(value.value);
}

function validTrace(value: unknown): boolean {
  return record(value) && typeof value.message === "string" && typeof value.severity === "number" &&
    Number.isFinite(value.severity) && isScriptTraceTime(value.time);
}

function validProblem(value: unknown): boolean {
  return record(value) && typeof value.code === "string" && typeof value.message === "string";
}

function validItemWrite(value: unknown): boolean {
  if (!record(value) || typeof value.nodeId !== "string" || typeof value.property !== "string") return false;
  const canonical = normalizeScriptItemWrite(value.property, value.value);
  return canonical !== undefined && Object.is(canonical, value.value);
}

function validInvocationReport(value: unknown, origin: Pick<ScriptSliceOrigin, "kind" | "source">): value is ScriptInvocationReport {
  if (!record(value) || !record(value.effects)) return false;
  const effects = value.effects;
  if (!Array.isArray(effects.reads) || !effects.reads.every(validTagRead) ||
      !Array.isArray(effects.writes) || !effects.writes.every(validWrite) ||
      !Array.isArray(effects.traces) || !effects.traces.every(validTrace) ||
      !Array.isArray(effects.problems) || !effects.problems.every(validProblem) ||
      ("itemWrites" in effects && (!Array.isArray(effects.itemWrites) || !effects.itemWrites.every(validItemWrite))) ||
      ("raisedEvents" in effects && !isRaisedEventBatch(effects.raisedEvents)) ||
      ("ui" in effects && (!Array.isArray(effects.ui) || !effects.ui.every(isScriptUiEffect)))) return false;
  if (value.ok === false) return !("resultState" in value) && typeof value.message === "string";
  if (value.ok !== true || !("value" in value)) return false;
  if (!("resultState" in value)) return true;
  if (value.resultState === "pending") return origin.kind === "trigger" && value.value === undefined;
  return value.resultState === "settled" && origin.kind === "continuation" && origin.source === "script";
}

export class ScriptWorker {
  readonly #worker: Worker;
  readonly #port: MessagePort;
  #active: PendingRequest | undefined;
  #closed: Error | undefined;
  #nextId = 0;
  #lastSlice = 0;
  #activeSlice: ScriptSliceOrigin | undefined;
  #cancelWatchdog: (() => void) | undefined;

  constructor(private readonly observer: ScriptWorkerObserver = {}) {
    const channel = new MessageChannel();
    this.#port = channel.port1;
    try {
      this.#worker = new InlineScriptWorker({ name: "deifinu-scripts" });
    } catch (error) {
      channel.port1.close();
      channel.port2.close();
      throw error;
    }

    this.#worker.addEventListener("error", (event) => {
      event.preventDefault();
      this.#stop(new Error("Script worker could not start or stopped unexpectedly."));
    });
    this.#port.addEventListener("message", (event: MessageEvent<unknown>) => this.#onReply(event.data));
    this.#port.addEventListener("messageerror", () => this.#stop(new Error("Script worker sent an unreadable reply.")));
    this.#port.start();
    try {
      // The port transfer is the worker's only message on its default channel.
      this.#worker.postMessage(null, [channel.port2]);
    } catch (error) {
      channel.port2.close();
      this.terminate();
      throw error;
    }
  }

  async load(moduleId: string, { source, dependencies, dynamicDependencies }: CompiledScriptModule): Promise<void> {
    const url = URL.createObjectURL(new Blob([source], { type: "text/javascript" }));
    try {
      await this.#request({ kind: "load", moduleId, url, dependencies, dynamicDependencies });
    } finally {
      URL.revokeObjectURL(url);
    }
  }

  async instantiate(moduleId: string, contextId: string): Promise<void> {
    await this.#request({ kind: "instantiate", moduleId, contextId });
  }

  invoke(contextId: string, exportName: string, args: readonly unknown[] = []): Promise<unknown> {
    return this.#request({ kind: "invoke", contextId, exportName, args });
  }

  async initialize(snapshot: ScriptTagSnapshot): Promise<void> {
    await this.#request({ kind: "initialize", snapshot });
  }

  async synchronize(update: ScriptTagDelta): Promise<void> {
    await this.#request({ kind: "synchronize", update });
  }

  async invokeScript(invocation: ScriptInvocation): Promise<ScriptInvocationReport> {
    const report = await this.#request({ kind: "invoke-script", invocation });
    if (!validInvocationReport(report, { kind: invocation.kindOfEntry ?? "invoke", source: "script" })) {
      throw new Error("Script worker sent an invalid invocation result.");
    }
    return report;
  }

  async dropContext(contextId: string): Promise<void> {
    await this.#request({ kind: "drop-context", contextId });
  }

  async dropInstance(contextId: string, placementId: string): Promise<void> {
    await this.#request({ kind: "drop-instance", contextId, placementId });
  }

  async setPaused(paused: boolean): Promise<void> {
    await this.#request({ kind: "pause", paused });
  }

  terminate(): void {
    this.#stop(new Error("Script worker was terminated."), false);
  }

  #request(command: ScriptCommand): Promise<unknown> {
    if (this.#closed) return Promise.reject(this.#closed);
    if (this.#active) return Promise.reject(new Error("A script worker request is already in progress."));

    return new Promise((resolve, reject) => {
      const id = ++this.#nextId;
      this.#active = { id, invocation: command.kind === "invoke-script" ? command.invocation : undefined,
        resolve, reject };
      if (!this.#activeSlice) this.#monitor();
      try {
        this.#port.postMessage({ ...command, id } satisfies ScriptWorkerRequest);
      } catch (error) {
        this.#takeActive();
        reject(error instanceof Error ? error : new Error("Script request could not be sent."));
      }
    });
  }

  #onReply(message: unknown): void {
    if (!message || typeof message !== "object" || !("kind" in message) || this.#closed) return;
    if (message.kind === "slice-begin" && "origin" in message && validSliceOrigin(message.origin)) {
      this.#begin(message.origin);
      return;
    }
    if (message.kind === "error" && "id" in message && message.id === scriptWorkerFatalErrorId &&
        "message" in message && typeof message.message === "string") {
      this.#stop(new Error(message.message));
      return;
    }
    if (message.kind === "slice-done" && this.#activeSlice && "id" in message && message.id === this.#activeSlice.id &&
        "report" in message) {
      if (validInvocationReport(message.report, this.#activeSlice)) this.#done(message.report);
      else this.#stop(new Error("Script worker sent an invalid invocation result."));
      return;
    }
    if (!this.#active || !("id" in message) || message.id !== this.#active.id) return;
    if (message.kind === "result" && "value" in message && !this.#active.invocation) {
      this.#takeActive()?.resolve(message.value);
    } else if (message.kind === "error" && "message" in message && typeof message.message === "string") {
      this.#takeActive()?.reject(new Error(message.message));
    }
  }

  #begin(origin: ScriptSliceOrigin): void {
    if (this.#activeSlice || origin.id <= this.#lastSlice) return;
    if (origin.requestId !== undefined) {
      const active = this.#active;
      const invocation = active?.invocation;
      if (!active || !invocation || active.id !== origin.requestId || invocation.contextId !== origin.contextId ||
          invocation.moduleId !== origin.moduleId || invocation.exportName !== origin.exportName ||
          invocation.scope !== origin.scope || invocation.targetId !== origin.targetId ||
          invocation.placementId !== origin.placementId ||
          origin.kind !== (invocation.kindOfEntry ?? "invoke")) return;
    }
    this.#lastSlice = origin.id;
    this.#activeSlice = origin;
    this.#monitor();
    this.observer.onBegin?.(origin);
  }

  #done(report: ScriptInvocationReport): void {
    const origin = this.#activeSlice;
    if (!origin) return;
    this.#activeSlice = undefined;
    this.#cancelWatchdog?.();
    this.#cancelWatchdog = undefined;
    if (origin.requestId !== undefined) {
      this.#takeActive()?.resolve(report);
    } else {
      if (this.#active) this.#monitor();
      this.observer.onBackgroundReport?.(origin, report);
    }
  }

  #monitor(): void {
    this.#cancelWatchdog?.();
    this.#cancelWatchdog = watch(() => this.#stop(new ScriptWorkerTimeoutError()));
  }

  #takeActive(): PendingRequest | undefined {
    const active = this.#active;
    this.#active = undefined;
    if (!this.#activeSlice) {
      this.#cancelWatchdog?.();
      this.#cancelWatchdog = undefined;
    }
    return active;
  }

  #stop(error: Error, notify = true): void {
    if (this.#closed) return;
    this.#closed = error;
    const origin = this.#activeSlice;
    this.#activeSlice = undefined;
    this.#port.close();
    this.#worker.terminate();
    this.#takeActive()?.reject(error);
    if (notify) this.observer.onStopped?.(error, origin);
  }
}
